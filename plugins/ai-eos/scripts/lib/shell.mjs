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
const DECLARATIONS = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
// `${X:-literal}` and `${X-literal}`: the guard judges the literal (the variable is set, or defaults to it).
const DEFAULT_LITERAL = /^\$\{[A-Za-z_][A-Za-z0-9_]*:?-([A-Za-z0-9_./+-]*)\}$/;
const VAR_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
const literalDefault = (w) => { const m = String(w).match(DEFAULT_LITERAL); return m ? m[1] : w; };

/**
 * `A="node /x/aieos.mjs"; $A check list`: literal assignments (plain, or after export/declare/local) define shell
 * variables, and a later `$A` / `${A}` in any word expands to its literal value. A command word that is exactly
 * `$A` runs that literal, so the guard judges the real command. A non-literal value (`$`, backticks, parentheses)
 * is recorded as null: a later `$A` command word is unresolvable (`unresolvedHead`), never expanded. Unset variables
 * stay as written and are unresolvable too (see parseCommand).
 */
function expandAssignments(segments, powershell) {
  if (powershell) return segments;
  const vars = new Map();
  const expandArg = (w) => w.replace(VAR_REF, (m, a, b) => {
    const v = vars.get(a || b);
    return typeof v === 'string' ? v : m;
  });
  return segments.map((seg) => {
    const words = seg.words || [];
    const assigns = words.length && DECLARATIONS.has(words[0]) ? words.slice(1) : words;
    if (assigns.length && assigns.every((w) => ASSIGN.test(w))) {
      for (const w of assigns) {
        const [, name, raw] = w.match(ASSIGN);
        const value = literalDefault(raw);
        // A non-literal value is recorded as null: a later `$name` command word is unresolvable, never expanded.
        if (/[$`()]/.test(value)) vars.set(name, null);
        else vars.set(name, value);
      }
      return seg;
    }
    const head = literalDefault(words[0] ?? '');
    const m = words.length ? head.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/) : null;
    const name = m && (m[1] || m[2]);
    // `words` keep the arguments as written; `resolvedArgs` holds them with literal variables filled in, for the secret checks.
    const original = words.slice(1);
    const resolved = original.map(expandArg);
    const resolvedArgs = resolved.some((w, i) => w !== original[i]) ? resolved : null;
    if (name && vars.has(name)) {
      if (vars.get(name) === null) return { ...seg, unresolvedHead: true };
      const value = vars.get(name).trim();
      if (value) return { ...seg, words: [...value.split(/\s+/), ...original], expanded: name, resolvedArgs };
    }
    if (!words.length) return seg;
    return { ...seg, words: [head, ...original], resolvedArgs };
  });
}

/**
 * Flatten a command line into segments, following $(), backticks, <( ), bash -c, eval,
 * su -c, cmd /c, powershell -Command, find -exec. Segments nested deeper than the limit
 * are reported with depthExceeded so the policy can refuse to guess.
 */
export function parseCommand(command, depth = 0, { powershell = false, nested: inSubst = false, fromWrapper = false, loneSubst = false } = {}) {
  if (depth > MAX_DEPTH) return [{ words: [], redirects: [], raw: String(command), heredocs: [], herestring: null, piped: false, wrapped: false, via: [], depthExceeded: true, nested: inSubst, pipeline: [] }];
  const subst = [];
  const segments = expandAssignments(tokenize(String(command ?? ''), subst, powershell), powershell);
  const out = [];
  segments.forEach((seg, i) => {
    const { words, wrapped, via } = unwrap(seg.words);
    // `pipeline`: the stages this segment's output runs through, in order (`find … | sort | xargs cat` gives sort, then xargs cat).
    const pipeline = [];
    for (let j = i + 1; j < segments.length && segments[j].piped; j++) {
      const stage = unwrap(segments[j].words);
      pipeline.push({ head: stage.words.length ? baseName(stage.words[0]) : '', via: stage.via });
    }
    // A command word with a variable, substitution or backquote names no command until it runs. The text of a whole
    // wrapper body that is one substitution (`eval "$(cat x)"`) is judged by the wrapper's own rule instead.
    const unresolvedHead = Boolean(seg.unresolvedHead) || (!powershell && /[$`]/.test(words[0] ?? '') && !/^\$env:/i.test(words[0]) && !(fromWrapper && loneSubst));
    out.push({ ...seg, words, wrapped, via, pipeline, nested: inSubst, unresolvedHead });
    const head = words.length ? baseName(words[0]) : '';
    const inner = (text, ps = false) => out.push(...parseCommand(text, depth + 1, {
      powershell: ps, nested: inSubst, fromWrapper: true, loneSubst: /^\s*(\$\([^]*\)|`[^`]*`)\s*$/.test(text),
    }));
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
