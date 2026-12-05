// Best-effort shell tokenizer for guard decisions (POSIX shells and PowerShell).
// It is NOT a full shell parser: it errs on the side of finding more commands, never fewer.
// Output: flat list of segments:
//   { words, redirects: [{op, target}], raw, heredocs: [body], herestring, piped, wrapped, via, depthExceeded }
//   (`via`: the wrapper words stripped in front of words[0], in order, e.g. ['command', 'xargs'] for `command xargs rm`)

const WRAPPERS = new Set(['sudo', 'doas', 'nohup', 'time', 'nice', 'ionice', 'command', 'exec', 'builtin', 'stdbuf', 'unbuffer', 'chronic', 'caffeinate']);
export const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'busybox', 'ash', 'mksh', 'tcsh', 'csh']);
const MAX_DEPTH = 8;

function readBalanced(s, start, open, close) {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      i = end === -1 ? s.length : end;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return s.length - 1;
}

function tokenize(input, nested, ps) {
  const segments = [];
  let words = [];
  let redirects = [];
  let heredocs = [];
  let herestring = null;
  let cur = '';
  let hasCur = false;
  let segStart = 0;
  let pendingRedirect = null;
  let pendingHeredocs = [];
  let piped = false;
  let nextPiped = false;
  const ESC = ps ? '`' : '\\';

  const endWord = () => {
    if (!hasCur) return;
    if (pendingRedirect) {
      if (pendingRedirect === '<<<') {
        herestring = cur;
      } else {
        redirects.push({ op: pendingRedirect, target: cur });
        if (pendingRedirect === '<<' || pendingRedirect === '<<-') {
          pendingHeredocs.push({ delim: cur, dash: pendingRedirect === '<<-', bodies: heredocs });
        }
      }
      pendingRedirect = null;
    } else {
      words.push(cur);
    }
    cur = '';
    hasCur = false;
  };
  const endSegment = (i) => {
    endWord();
    if (words.length || redirects.length) {
      segments.push({ words, redirects, raw: input.slice(segStart, i).trim(), heredocs, herestring, piped });
    }
    words = [];
    redirects = [];
    heredocs = [];
    herestring = null;
    piped = nextPiped;
    nextPiped = false;
    segStart = i + 1;
  };

  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === ESC) {
      if (input[i + 1] === '\n' || (input[i + 1] === '\r' && input[i + 2] === '\n')) {
        i += input[i + 1] === '\r' ? 2 : 1; // line continuation
        continue;
      }
      if (i + 1 < input.length) cur += input[++i];
      hasCur = true;
      continue;
    }
    if (c === '#' && !hasCur) {
      // comment to end of line
      const nl = input.indexOf('\n', i);
      i = (nl === -1 ? input.length : nl) - 1;
      continue;
    }
    if (c === "'") {
      const end = input.indexOf("'", i + 1);
      cur += input.slice(i + 1, end === -1 ? input.length : end);
      i = end === -1 ? input.length : end;
      hasCur = true;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      for (; j < input.length && input[j] !== '"'; j++) {
        // POSIX: \ escapes only $ ` " \ newline inside double quotes. PowerShell: ` escapes.
        if (!ps && input[j] === '\\' && j + 1 < input.length && '$`"\\\n'.includes(input[j + 1])) {
          cur += input[++j];
        } else if (ps && input[j] === '`' && j + 1 < input.length) {
          cur += input[++j];
        } else if (input[j] === '$' && input[j + 1] === '(') {
          const end = readBalanced(input, j + 1, '(', ')');
          nested.push(input.slice(j + 2, end));
          cur += input.slice(j, end + 1);
          j = end;
        } else if (!ps && input[j] === '`') {
          // Backquoted substitution: its text stays in the word, so the word is unresolvable like $(...).
          const end = input.indexOf('`', j + 1);
          const stop = end === -1 ? input.length : end;
          nested.push(input.slice(j + 1, stop));
          cur += input.slice(j, stop + 1);
          j = stop;
        } else {
          cur += input[j];
        }
      }
      i = j;
      hasCur = true;
      continue;
    }
    if (c === '$' && input[i + 1] === '(') {
      const end = readBalanced(input, i + 1, '(', ')');
      nested.push(input.slice(i + 2, end));
      cur += input.slice(i, end + 1);
      i = end;
      hasCur = true;
      continue;
    }
    if (!ps && c === '`') {
      // Backquoted substitution: its text stays in the word, so the word is unresolvable like $(...).
      const end = input.indexOf('`', i + 1);
      const stop = end === -1 ? input.length : end;
      nested.push(input.slice(i + 1, stop));
      cur += input.slice(i, stop + 1);
      i = stop;
      hasCur = true;
      continue;
    }
    if (c === '>' || c === '<') {
      let op = c;
      if (hasCur && /^\d$/.test(cur)) {
        op = cur + c; // fd prefix such as 2> or 1>
        cur = '';
        hasCur = false;
      } else {
        endWord();
      }
      if ((c === '<' || c === '>') && input[i + 1] === '(') {
        // process substitution <( ... ) / >( ... )
        const end = readBalanced(input, i + 1, '(', ')');
        nested.push(input.slice(i + 2, end));
        i = end;
        hasCur = true;
        cur = '<(…)';
        continue;
      }
      while ('<>|&-'.includes(input[i + 1] || '\0')) {
        if (input[i + 1] === '&' && /\d/.test(input[i + 2] || '')) {
          i++;
          while (/\d/.test(input[i + 1] || '')) i++;
          op = 'dup';
          break;
        }
        op += input[++i];
      }
      if (op === 'dup' || /&$/.test(op)) continue; // 2>&1 style duplication
      pendingRedirect = op.replace(/^&/, '');
      continue;
    }
    if (c === '&' && input[i + 1] === '>') {
      endWord();
      i++;
      if (input[i + 1] === '>') i++;
      pendingRedirect = '>';
      continue;
    }
    if (c === '\n' || c === '\r') {
      endWord();
      if (c === '\r') continue;
      if (pendingHeredocs.length) {
        endSegment(i);
        // Capture heredoc bodies; they are evaluated only when fed to a shell/interpreter.
        let pos = i + 1;
        for (const h of pendingHeredocs) {
          const lines = [];
          for (;;) {
            const nl = input.indexOf('\n', pos);
            const line = input.slice(pos, nl === -1 ? input.length : nl).replace(/\r$/, '');
            pos = nl === -1 ? input.length : nl + 1;
            if ((h.dash ? line.trim() : line) === h.delim) break;
            lines.push(line);
            if (nl === -1) break;
          }
          h.bodies.push(lines.join('\n'));
        }
        pendingHeredocs = [];
        i = pos - 1;
        segStart = pos;
        continue;
      }
      endSegment(i);
      continue;
    }
    if (c === '{' && input[i + 1] === '}') {
      cur += '{}'; // find -exec placeholder
      i++;
      hasCur = true;
      continue;
    }
    if (c === '|') {
      if (input[i + 1] === '|') {
        endSegment(i);
        i++;
        continue;
      }
      endSegment(i);
      piped = true;
      if (input[i + 1] === '&') i++;
      continue;
    }
    if (c === ';' || c === '&' || c === '(' || c === ')') {
      if (c === '&' && input[i + 1] === '&') i++;
      endSegment(i);
      continue;
    }
    // A shell function body `f() { … }` is split here: its commands are judged as ordinary calls (with `"$@"` as
    // written), so a wrapper around the engine is judged by its definition, and an unknown call fails closed.
    if (c === '{' || c === '}') {
      if (hasCur) {
        cur += c;
        continue;
      }
      endSegment(i);
      continue;
    }
    if (c === ' ' || c === '\t') {
      endWord();
      continue;
    }
    cur += c;
    hasCur = true;
  }
  endSegment(input.length);
  return segments;
}

export function baseName(word) {
  const w = String(word).replace(/\\/g, '/');
  const b = w.slice(w.lastIndexOf('/') + 1).toLowerCase();
  return b.replace(/\.(exe|cmd|bat|ps1|com)$/, '');
}

const VALUE_FLAGS = {
  sudo: /^-[a-zA-Z]*[ugCDhprtUT]$/,
  doas: /^-[a-zA-Z]*[uC]$/,
  nice: /^-n$/,
  ionice: /^-[cnp]$/,
  stdbuf: /^-[ioe]$/,
  time: /^-[fo]$/,
  exec: /^-a$/,
};

/**
 * Strip wrappers (sudo, env VAR=x, NAME=value, command, builtin, exec, nohup, time -p, timeout 5, xargs …) so words[0]
 * is the real command, repeatedly (`nohup command time xargs rm`). Every stripped wrapper word is listed in `via`, so a
 * policy rule about a wrapper (xargs) sees it wherever it stands: a wrapper in front never hides what the bare command
 * would show.
 */
function unwrap(words) {
  let w = [...words];
  let wrapped = false;
  const via = [];
  for (let guard = 0; guard < 12 && w.length; guard++) {
    const head = baseName(w[0]);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) {
      w = w.slice(1);
      via.push('=');
      wrapped = true;
    } else if (head === 'env') {
      let k = 1;
      while (k < w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[k]) || w[k].startsWith('-'))) {
        if (/^-(u|C|S)$/.test(w[k])) k++;
        k++;
      }
      if (k >= w.length) return { words: w, wrapped, via }; // bare `env` prints the environment
      w = w.slice(k);
      via.push(head);
      wrapped = true;
    } else if (WRAPPERS.has(head)) {
      let k = 1;
      const valueFlag = VALUE_FLAGS[head];
      while (k < w.length && w[k].startsWith('-')) {
        if (valueFlag && valueFlag.test(w[k]) && k + 1 < w.length) k++;
        k++;
      }
      w = w.slice(k);
      via.push(head);
      wrapped = true;
    } else if (head === 'timeout') {
      let k = 1;
      while (k < w.length && w[k].startsWith('-')) {
        if (/^-[sk]$/.test(w[k])) k++;
        k++;
      }
      w = w.slice(k + 1); // skip the duration
      via.push(head);
      wrapped = true;
    } else if (head === 'xargs') {
      let k = 1;
      while (k < w.length && w[k].startsWith('-')) {
        if (/^-[IdEsLnPa]$/.test(w[k])) k++;
        k++;
      }
      w = w.slice(k);
      via.push(head);
      wrapped = true;
    } else if (head === 'wsl') {
      let k = 1;
      while (k < w.length && (w[k].startsWith('-') || w[k] === '--')) {
        if (/^(-d|--distribution|-u|--user|--cd)$/.test(w[k])) k++;
        k++;
      }
      w = w.slice(k);
      via.push(head);
      wrapped = true;
    } else {
      break;
    }
  }
  return { words: w, wrapped, via };
}

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
/**
 * `A="node /x/aieos.mjs"; $A check list`: a segment made only of literal assignments defines shell variables, and a
 * later segment whose command word is exactly `$A` / `${A}` runs that literal. Expand it so the guard judges the
 * real command instead of an unresolvable `$A`. Only literal values (no `$`, backticks or parentheses) are expanded;
 * anything else stays as written (and stays unresolvable to the policy).
 */
function expandAssignments(segments, powershell) {
  if (powershell) return segments;
  const vars = new Map();
  return segments.map((seg) => {
    const words = seg.words || [];
    if (words.length && words.every((w) => ASSIGN.test(w))) {
      for (const w of words) {
        const [, name, value] = w.match(ASSIGN);
        // A non-literal value is recorded as null: a later `$name` command word is unresolvable, never expanded.
        if (/[$`()]/.test(value)) vars.set(name, null);
        else vars.set(name, value);
      }
      return seg;
    }
    const m = words.length ? words[0].match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/) : null;
    const name = m && (m[1] || m[2]);
    if (!name || !vars.has(name)) return seg;
    if (vars.get(name) === null) return { ...seg, unresolvedHead: true };
    const value = vars.get(name).trim();
    if (!value) return seg;
    return { ...seg, words: [...value.split(/\s+/), ...words.slice(1)], expanded: name };
  });
}

/**
 * Flatten a command line into segments, following $(), backticks, <( ), bash -c, eval,
 * su -c, cmd /c, powershell -Command, find -exec. Segments nested deeper than the limit
 * are reported with depthExceeded so the policy can refuse to guess.
 */
export function parseCommand(command, depth = 0, { powershell = false, nested: inSubst = false } = {}) {
  if (depth > MAX_DEPTH) return [{ words: [], redirects: [], raw: String(command), heredocs: [], herestring: null, piped: false, wrapped: false, via: [], depthExceeded: true, nested: inSubst }];
  const subst = [];
  const segments = expandAssignments(tokenize(String(command ?? ''), subst, powershell), powershell);
  const out = [];
  segments.forEach((seg, i) => {
    const { words, wrapped, via } = unwrap(seg.words);
    // `pipedTo`: the command this segment's output is piped into (`find … | xargs cat` gives xargs/cat), or null.
    const next = segments[i + 1];
    const pipedWords = next && next.piped ? unwrap(next.words) : null;
    const pipedTo = pipedWords && pipedWords.words.length ? { head: baseName(pipedWords.words[0]), via: pipedWords.via } : null;
    // `nested`: the segment runs inside $(…), backquotes or <( ), so its output is spliced into another command.
    out.push({ ...seg, words, wrapped, via, pipedTo, nested: inSubst });
    const head = words.length ? baseName(words[0]) : '';
    const inner = (text, ps = false) => out.push(...parseCommand(text, depth + 1, { powershell: ps, nested: inSubst }));
    if (SHELLS.has(head) || head === 'su' || head === 'script') {
      const idx = words.findIndex((w, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(w));
      if (idx !== -1 && words[idx + 1]) inner(words[idx + 1]);
    } else if (head === 'eval' && words.length > 1) {
      inner(words.slice(1).join(' '));
    } else if (head === 'cmd') {
      const idx = words.findIndex((w) => /^\/[ck]$/i.test(w));
      if (idx !== -1) inner(words.slice(idx + 1).join(' '));
    } else if (head === 'powershell' || head === 'pwsh') {
      const idx = words.findIndex((w) => /^-(c|command)$/i.test(w));
      if (idx !== -1 && words[idx + 1]) inner(words.slice(idx + 1).join(' '), true);
    } else if (head === 'iex' || head === 'invoke-expression') {
      if (words.length > 1) inner(words.slice(1).join(' '), true);
    } else if (head === 'find') {
      const idx = words.findIndex((w) => w === '-exec' || w === '-execdir' || w === '-ok' || w === '-okdir');
      if (idx !== -1) {
        const end = words.findIndex((w, k) => k > idx && (w === ';' || w === '+' || w === '\\;'));
        inner(words.slice(idx + 1, end === -1 ? undefined : end).join(' '));
      }
    }
  });
  for (const n of subst) out.push(...parseCommand(n, depth + 1, { powershell, nested: true }));
  return out;
}
