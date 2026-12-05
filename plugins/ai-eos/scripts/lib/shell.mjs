// Best-effort shell tokenizer for guard decisions (POSIX shells and PowerShell).
// It is NOT a full shell parser: it errs on the side of finding more commands, never fewer, and it is fail-safe about
// values. Every command substitution, backquote and process substitution body, wherever it appears (arguments,
// assignments and arrays, redirection targets, unquoted heredoc bodies, ${…} operands), is parsed as a command of its own.
// Only plain literal values are tracked (`A=lit`, `A="lit"`, `A=${B:-lit}`, `B=$A`, `for f in a b`); anything else the
// guard cannot cheaply understand (arrays, substitutions, read, mapfile, select, +=, ${a[0]}, ${A%x}, a for loop over a
// non-literal list, a name assigned inside a loop or function body) is UNKNOWN, and the policy treats a word holding an
// UNKNOWN value as a command it cannot judge. Every step is linear in the input; values are capped (MAX_VALUE characters,
// MAX_CANDIDATES alternatives) and become UNKNOWN past the cap.
// Output: flat list of segments:
//   { words, redirects: [{op, target}], raw, heredocs: [body], herestring, piped, wrapped, via, depthExceeded, pipeline,
//     unresolvedHead, resolvedArgs, resolvedInputs, unknownArg, unknownInput, substArgs, unterminated }
//   (`via`: the wrapper words stripped in front of words[0], in order, e.g. ['command', 'xargs'] for `command xargs rm`)

const WRAPPERS = new Set(['sudo', 'doas', 'nohup', 'time', 'nice', 'ionice', 'command', 'exec', 'builtin', 'stdbuf', 'unbuffer', 'chronic', 'caffeinate']);
export const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'busybox', 'ash', 'mksh', 'tcsh', 'csh']);
const MAX_DEPTH = 8;
// A command line longer than this is not parsed at all: the policy judges it as a command it cannot understand.
export const MAX_COMMAND_LENGTH = 100 * 1024;
const MAX_VALUE = 4096;
const MAX_CANDIDATES = 16;
const MAX_EXPANSION_DEPTH = 32;

// Grammar words at command position: dropped, so the command after them is judged (`while true; do rm -rf src; done`).
const PREFIX_KEYWORDS = new Set(['do', 'then', 'else', 'elif', '!', 'coproc']);
const CLOSE_KEYWORDS = { fi: 'if', done: 'loop', esac: 'case' };
const ARRAY_START = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=$/;
const FUNC_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

/**
 * Index of the character that closes a construct opened just before `start`: `)` for $( <( >( ('p'), `}` for ${ ('b',
 * or 'B' inside double quotes, where single quotes are literal), the closing backquote ('t'). Quotes, escapes and nested
 * constructs are skipped with an explicit stack (no recursion). -1 when the input ends first.
 */
function findClose(s, start, kind) {
  const stack = [kind];
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    const top = stack[stack.length - 1];
    if (c === '\\') {
      i++;
      continue;
    }
    if (top === 'q') {
      if (c === '"') stack.pop();
      else if (c === '$' && s[i + 1] === '(') { stack.push('p'); i++; }
      else if (c === '$' && s[i + 1] === '{') { stack.push('B'); i++; }
      else if (c === '`') stack.push('t');
      continue;
    }
    if (c === "'" && top !== 'B') {
      const end = s.indexOf("'", i + 1);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (c === '"') stack.push('q');
    else if (c === '`') {
      if (top === 't') stack.pop();
      else stack.push('t');
    } else if (c === '$' && s[i + 1] === '(') { stack.push('p'); i++; }
    else if (c === '$' && s[i + 1] === '{') { stack.push('b'); i++; }
    else if (c === '(' && top === 'p') stack.push('p');
    else if (c === ')' && top === 'p') stack.pop();
    else if (c === '{' && (top === 'b' || top === 'B')) stack.push(top);
    else if (c === '}' && (top === 'b' || top === 'B')) stack.pop();
    else continue;
    if (!stack.length) return i;
  }
  return -1;
}

/** The text of a backquoted substitution as the shell runs it: \` \$ \\ lose their backslash. */
const unescapeBackquoted = (text) => text.replace(/\\([`$\\])/g, '$1');

/**
 * Collect every $( … ) and backquoted body in text whose quotes do not protect them (an unquoted heredoc body, the
 * operand of ${…}). Single and double quotes are not special here, so this finds a superset of what the shell runs.
 */
function scanSubsts(text, subs, scan) {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      i++;
    } else if (c === '$' && text[i + 1] === '(') {
      const end = findClose(text, i + 2, 'p');
      subs.push({ text: text.slice(i + 2, end === -1 ? text.length : end), proc: false });
      if (end === -1) {
        scan.unterminated = true;
        return;
      }
      i = end;
    } else if (c === '`') {
      const end = findClose(text, i + 1, 't');
      subs.push({ text: unescapeBackquoted(text.slice(i + 1, end === -1 ? text.length : end)), proc: false });
      if (end === -1) {
        scan.unterminated = true;
        return;
      }
      i = end;
    }
  }
}

const ANSI_ESCAPES = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
/** `$'…'` (ANSI-C quoting) decoded: { end (index of the closing quote), value }. */
function readAnsiC(s, i, scan) {
  let value = '';
  for (let j = i + 2; j < s.length; j++) {
    const c = s[j];
    if (c === "'") return { end: j, value };
    if (c !== '\\') {
      value += c;
      continue;
    }
    const n = s[j + 1];
    if (n === undefined) break;
    if (n in ANSI_ESCAPES) {
      value += ANSI_ESCAPES[n];
      j++;
    } else if (n === 'x' || n === 'u' || n === 'U') {
      const max = n === 'x' ? 2 : n === 'u' ? 4 : 8;
      const m = s.slice(j + 2, j + 2 + max).match(/^[0-9a-fA-F]+/);
      if (m) {
        const code = parseInt(m[0], 16);
        value += code <= 0x10ffff ? String.fromCodePoint(code) : '';
        j += 1 + m[0].length;
      } else {
        value += `\\${n}`;
        j++;
      }
    } else if (/[0-7]/.test(n)) {
      const m = s.slice(j + 1, j + 4).match(/^[0-7]{1,3}/);
      value += String.fromCharCode(parseInt(m[0], 8) & 0xff);
      j += m[0].length;
    } else if (n === 'c' && s[j + 2] !== undefined) {
      value += String.fromCharCode(s.charCodeAt(j + 2) & 0x1f);
      j += 2;
    } else {
      value += `\\${n}`;
      j++;
    }
  }
  scan.unterminated = true;
  return { end: s.length - 1, value };
}

/**
 * A `$` at s[i] (unquoted, or inside double quotes when dq): { end, raw, part } where part is a value piece (a literal
 * string, or { type: var | brace | special | subst }), or null when the `$` is a literal character.
 */
function readDollar(s, i, dq, subs, scan) {
  const n = s[i + 1];
  if (n === '(') {
    const end = findClose(s, i + 2, 'p');
    const stop = end === -1 ? s.length : end;
    if (end === -1) scan.unterminated = true;
    const text = s.slice(i + 2, stop);
    subs.push({ text, proc: false });
    return { end: stop, raw: s.slice(i, stop + 1), part: { type: 'subst', text } };
  }
  if (n === '{') {
    const end = findClose(s, i + 2, dq ? 'B' : 'b');
    const stop = end === -1 ? s.length : end;
    if (end === -1) scan.unterminated = true;
    const text = s.slice(i + 2, stop);
    scanSubsts(text, subs, scan);
    const raw = s.slice(i, stop + 1);
    return { end: stop, raw, part: { type: 'brace', text, raw, dq } };
  }
  if (n !== undefined && /[A-Za-z_]/.test(n)) {
    let j = i + 1;
    while (j + 1 < s.length && /[A-Za-z0-9_]/.test(s[j + 1])) j++;
    const raw = s.slice(i, j + 1);
    return { end: j, raw, part: { type: 'var', name: raw.slice(1), raw } };
  }
  if (n !== undefined && /[0-9@*#?$!-]/.test(n)) {
    const raw = s.slice(i, i + 2);
    return { end: i + 1, raw, part: { type: 'special', raw } };
  }
  if (!dq && n === "'") {
    const { end, value } = readAnsiC(s, i, scan);
    return { end, raw: value, part: value };
  }
  if (!dq && n === '"') return { end: i, raw: '', part: '' }; // $"…" is a double-quoted string
  return null;
}

/** A backquote at s[i]: its body is a substitution. */
function readBacktick(s, i, subs, scan) {
  const end = findClose(s, i + 1, 't');
  const stop = end === -1 ? s.length : end;
  if (end === -1) scan.unterminated = true;
  const text = unescapeBackquoted(s.slice(i + 1, stop));
  subs.push({ text, proc: false });
  return { end: stop, raw: s.slice(i, stop + 1), part: { type: 'subst', text } };
}

/**
 * Read a double-quoted string starting at s[i] === '"' into the word builder (lit for literal text, part for an
 * expansion). POSIX: \ escapes only $ ` " \ newline inside double quotes. Returns the index of the closing quote.
 */
function readDoubleQuoted(s, i, subs, scan, lit, part) {
  let j = i + 1;
  for (; j < s.length && s[j] !== '"'; j++) {
    const c = s[j];
    if (c === '\\' && j + 1 < s.length && '$`"\\\n'.includes(s[j + 1])) {
      lit(s[++j]);
    } else if (c === '$') {
      const r = readDollar(s, j, true, subs, scan);
      if (r) {
        part(r.raw, r.part);
        j = r.end;
      } else lit('$');
    } else if (c === '`') {
      const r = readBacktick(s, j, subs, scan);
      part(r.raw, r.part);
      j = r.end;
    } else {
      lit(c);
    }
  }
  if (j >= s.length) scan.unterminated = true;
  return j;
}

/** The value pieces of a word given as text (the operand of ${X:-…}): quotes removed, expansions kept as parts. */
function wordParts(s) {
  const parts = [];
  const subs = [];
  const scan = {};
  const lit = (t) => {
    if (typeof parts[parts.length - 1] === 'string') parts[parts.length - 1] += t;
    else parts.push(t);
  };
  const part = (raw, p) => (typeof p === 'string' ? lit(p) : parts.push(p));
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      if (i + 1 < s.length) lit(s[++i]);
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1);
      lit(s.slice(i + 1, end === -1 ? s.length : end));
      i = end === -1 ? s.length : end;
    } else if (c === '"') {
      i = readDoubleQuoted(s, i, subs, scan, lit, part);
    } else if (c === '$') {
      const r = readDollar(s, i, false, subs, scan);
      if (r) {
        part(r.raw, r.part);
        i = r.end;
      } else lit('$');
    } else if (c === '`') {
      const r = readBacktick(s, i, subs, scan);
      part(r.raw, r.part);
      i = r.end;
    } else lit(c);
  }
  return parts;
}

/**
 * Split a command line into segments (simple commands) with their words, redirections, heredoc bodies and the shell
 * structure around them: the separator before each (`sepBefore`), whether it runs conditionally or in a subshell
 * (`cond`), inside a loop or function body (`loopy`), as a `for`/`select` header, or fed by a pipe (`piped`, also for
 * every command of a compound the pipe feeds). `intervals` lists the pipelines ([first, end) segment indices).
 */
function tokenize(input, ps, opts = {}) {
  const scan = { unterminated: false };
  const segments = [];
  const intervals = [];
  // Open compounds (paren, brace, if, loop, case; func marks a function body) and, per level, the current pipeline.
  const frames = [];
  const levels = [{ pipeStart: 0, hasPipe: false }];
  let words = [];
  let metas = [];
  let redirects = [];
  let redirectMetas = [];
  let heredocs = [];
  let herestring = null;
  let herestringMeta = null;
  let substs = [];
  let cur = '';
  let parts = null;
  let hasCur = false;
  let quoted = false;
  let segStart = 0;
  let pendingRedirect = null;
  let pendingHeredocs = [];
  let piped = false;
  let lastSep = null;
  let pendingHeader = null;
  let pendingFuncName = false;
  let pendingFunc = false;
  let pendingKeyword = false;
  const ESC = ps ? '`' : '\\';

  const lit = (t) => {
    cur += t;
    hasCur = true;
    if (parts) {
      if (typeof parts[parts.length - 1] === 'string') parts[parts.length - 1] += t;
      else parts.push(t);
    }
  };
  const part = (raw, p) => {
    if (typeof p === 'string') {
      lit(p);
      return;
    }
    if (!parts) parts = cur ? [cur] : [];
    cur += raw;
    hasCur = true;
    parts.push(p);
  };
  const closePipeline = (level) => {
    if (level.hasPipe) intervals.push([level.pipeStart, segments.length]);
    level.hasPipe = false;
    level.pipeStart = segments.length;
  };
  const pushFrame = (kind, extra = {}) => {
    const func = pendingFunc;
    pendingFunc = false;
    pendingFuncName = false;
    // Each frame carries what holds for it and every frame around it, so a segment reads them in constant time.
    const outer = frames[frames.length - 1];
    const frame = { kind, func, piped, ...extra };
    frame.allPiped = Boolean(outer?.allPiped || piped);
    frame.allCond = Boolean(outer?.allCond || kind !== 'brace' || func);
    frame.allLoopy = Boolean(outer?.allLoopy || kind === 'loop' || func);
    frames.push(frame);
    levels.push({ pipeStart: segments.length, hasPipe: false });
  };
  const popFrame = (kind) => {
    for (let k = frames.length - 1; k >= 0; k--) {
      if (frames[k].kind !== kind) continue;
      while (frames.length > k) {
        closePipeline(levels.pop());
        frames.pop();
      }
      return;
    }
    // A fi, done or esac with nothing to close: the shell rejects the line, so the guard does not guess what runs.
    if (kind === 'if' || kind === 'loop' || kind === 'case') scan.unterminated = true;
  };
  const resetWord = () => {
    cur = '';
    parts = null;
    hasCur = false;
    quoted = false;
  };
  const endWord = () => {
    if (!hasCur) return;
    const meta = parts && parts.some((p) => typeof p !== 'string') ? { parts } : null;
    if (pendingRedirect) {
      if (pendingRedirect === '<<<') {
        herestring = cur;
        herestringMeta = meta;
      } else {
        redirects.push({ op: pendingRedirect, target: cur });
        redirectMetas.push(meta);
        if (pendingRedirect === '<<' || pendingRedirect === '<<-') {
          pendingHeredocs.push({ delim: cur, dash: pendingRedirect === '<<-', bodies: heredocs, substs, literal: quoted || Boolean(meta) });
        }
      }
      pendingRedirect = null;
      resetWord();
      return;
    }
    if (!ps && !words.length && !meta) {
      // Shell grammar at command position.
      if (pendingFuncName && FUNC_NAME.test(cur)) {
        pendingFuncName = false;
        pendingFunc = true;
        resetWord();
        return;
      }
      if (PREFIX_KEYWORDS.has(cur) || (quoted && (cur in CLOSE_KEYWORDS || ['if', 'while', 'until'].includes(cur)))) {
        pendingKeyword = true;
        resetWord();
        return;
      }
      if (!quoted) {
        if (cur === 'if' || cur === 'while' || cur === 'until') {
          pushFrame(cur === 'if' ? 'if' : 'loop');
          pendingKeyword = true;
          resetWord();
          return;
        }
        if (cur === 'function') {
          pendingFuncName = true;
          pendingKeyword = true;
          resetWord();
          return;
        }
        if (cur in CLOSE_KEYWORDS) {
          popFrame(CLOSE_KEYWORDS[cur]);
          pendingKeyword = true;
          if (segments.length) segments[segments.length - 1].keyword = true;
          resetWord();
          return;
        }
        if (cur === 'for' || cur === 'select') {
          pushFrame('loop');
          pendingHeader = frames[frames.length - 1];
        } else if (cur === 'case') {
          pushFrame('case');
          pendingHeader = frames[frames.length - 1];
        }
      }
    }
    words.push(cur);
    metas.push(meta);
    resetWord();
  };
  const endSegment = (i, sep = null) => {
    endWord();
    if (words.length || redirects.length) {
      // A redirection without a command (`done < list`, `} > out`, `$(<file)`) reads or writes like `cat` / `:`.
      const synthetic = !words.length;
      if (synthetic) {
        words = [redirects.some((r) => /^\d*<{1,2}-?$/.test(r.op)) || herestring !== null ? 'cat' : ':'];
        metas = [null];
      }
      const own = pendingHeader;
      // The frames around this segment: a loop or case header is not inside its own frame.
      const top = frames[frames.length - 1];
      let around = top === own ? frames[frames.length - 2] : top;
      if (own && top !== own) {
        const enclosing = frames.filter((f) => f !== own);
        around = { allPiped: enclosing.some((f) => f.piped), allCond: enclosing.some((f) => f.kind !== 'brace' || f.func), allLoopy: enclosing.some((f) => f.kind === 'loop' || f.func) };
      }
      segments.push({
        words, metas, redirects, redirectMetas, raw: input.slice(segStart, i).trim(), heredocs, herestring, herestringMeta, substs,
        piped: piped || Boolean(around?.allPiped),
        sepBefore: lastSep,
        cond: Boolean(around?.allCond),
        loopy: Boolean(around?.allLoopy),
        header: Boolean(own),
        synthetic,
        keyword: pendingKeyword,
      });
      pendingKeyword = false;
      lastSep = null;
      pendingHeader = null;
      piped = false;
      words = [];
      metas = [];
      redirects = [];
      redirectMetas = [];
      heredocs = [];
      herestring = null;
      herestringMeta = null;
      substs = [];
    }
    if (sep) {
      lastSep = sep;
      if (sep === '|') levels[levels.length - 1].hasPipe = true;
      else closePipeline(levels[levels.length - 1]);
    }
    segStart = i + 1;
  };

  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === ESC) {
      if (input[i + 1] === '\n' || (input[i + 1] === '\r' && input[i + 2] === '\n')) {
        i += input[i + 1] === '\r' ? 2 : 1; // line continuation
        continue;
      }
      if (i + 1 < input.length) lit(input[++i]);
      hasCur = true;
      quoted = true;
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
      if (end === -1) scan.unterminated = true;
      lit(input.slice(i + 1, end === -1 ? input.length : end));
      i = end === -1 ? input.length : end;
      hasCur = true;
      quoted = true;
      continue;
    }
    if (c === '"') {
      hasCur = true;
      quoted = true;
      if (ps) {
        // PowerShell: ` escapes inside double quotes; $( … ) is a subexpression.
        let j = i + 1;
        for (; j < input.length && input[j] !== '"'; j++) {
          if (input[j] === '`' && j + 1 < input.length) lit(input[++j]);
          else if (input[j] === '$' && input[j + 1] === '(') {
            const end = findClose(input, j + 2, 'p');
            const stop = end === -1 ? input.length : end;
            substs.push({ text: input.slice(j + 2, stop), proc: false });
            lit(input.slice(j, stop + 1));
            j = stop;
          } else lit(input[j]);
        }
        i = j;
        continue;
      }
      i = readDoubleQuoted(input, i, substs, scan, lit, part);
      continue;
    }
    if (c === '$' && input[i + 1] === '(') {
      const r = readDollar(input, i, false, substs, scan);
      if (ps) lit(r.raw);
      else part(r.raw, r.part);
      i = r.end;
      continue;
    }
    if (c === '$' && !ps) {
      const r = readDollar(input, i, false, substs, scan);
      if (r) {
        part(r.raw, r.part);
        i = r.end;
      } else lit('$');
      continue;
    }
    if (!ps && c === '`') {
      const r = readBacktick(input, i, substs, scan);
      part(r.raw, r.part);
      i = r.end;
      continue;
    }
    if (c === '>' || c === '<') {
      let op = c;
      if (hasCur && /^\d$/.test(cur) && !parts) {
        op = cur + c; // fd prefix such as 2> or 1>
        resetWord();
      } else {
        endWord();
      }
      if (input[i + 1] === '(') {
        // process substitution <( ... ) / >( ... )
        const end = findClose(input, i + 2, 'p');
        const stop = end === -1 ? input.length : end;
        if (end === -1) scan.unterminated = true;
        const text = input.slice(i + 2, stop);
        substs.push({ text, proc: true });
        i = stop;
        cur = '<(…)';
        parts = [{ type: 'proc', text }];
        hasCur = true;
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
        endSegment(i, '\n');
        // Capture heredoc bodies; they are evaluated as scripts only when fed to a shell/interpreter. The $( … ) and
        // backquotes of an unquoted body run while the heredoc is read, so they are judged as commands.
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
          const body = lines.join('\n');
          h.bodies.push(body);
          if (!h.literal && !ps) scanSubsts(body, h.substs, scan);
        }
        pendingHeredocs = [];
        i = pos - 1;
        segStart = pos;
        continue;
      }
      endSegment(i, '\n');
      continue;
    }
    if (c === '{' && input[i + 1] === '}') {
      lit('{}'); // find -exec placeholder
      i++;
      continue;
    }
    if (c === '|') {
      if (input[i + 1] === '|') {
        endSegment(i, '||');
        i++;
        continue;
      }
      endSegment(i, '|');
      piped = true;
      if (input[i + 1] === '&') i++;
      continue;
    }
    if (c === '(' && !ps) {
      // `a=( … )`: an array assignment. Its elements are words; their substitutions are collected for judging.
      if (hasCur && !opts.noArrays && !pendingRedirect && !quoted && ARRAY_START.test(cur)) {
        const end = findClose(input, i + 1, 'p');
        const stop = end === -1 ? input.length : end;
        if (end === -1) scan.unterminated = true;
        const inner = tokenize(input.slice(i + 1, stop), ps, { noArrays: true });
        const elements = [];
        for (const s of inner.segments) {
          substs.push(...s.substs);
          s.words.forEach((w, k) => elements.push({ word: w, meta: s.metas[k] }));
        }
        // Operators, groups or redirections inside the parentheses are no array the shell accepts: the guard does not guess.
        if (inner.unterminated || inner.segments.some((x, k) => k > 0 && x.sepBefore !== '\n') || inner.intervals.length || inner.segments.some((s) => s.redirects.length || s.synthetic || [';', '&', '&&', '||', '|'].includes(s.sepBefore))) scan.unterminated = true;
        part(input.slice(i, stop + 1), { type: 'array', elements });
        i = stop;
        continue;
      }
      // `name() { … }` / `name () ( … )`: a function definition; its body follows.
      const name = hasCur ? cur : (words.length === 1 && !redirects.length ? words[0] : null);
      if (name && FUNC_NAME.test(name) && (hasCur ? !words.length : true) && /^\s*\)/.test(input.slice(i + 1, i + 64))) {
        i = input.indexOf(')', i + 1);
        resetWord();
        words = [];
        metas = [];
        pendingFunc = true;
        pendingFuncName = false;
        continue;
      }
    }
    if (c === ';' || c === '&' || c === '(' || c === ')') {
      if (c === '&' && input[i + 1] === '&') {
        endSegment(i, '&&');
        i++;
        continue;
      }
      if (c === ')' && !ps && frames.length && frames[frames.length - 1].kind === 'case') {
        endSegment(i, ';'); // the end of a case pattern
        continue;
      }
      endSegment(i, c === ';' || c === '&' ? c : null);
      if (c === '(') pushFrame('paren');
      else if (c === ')') popFrame('paren');
      continue;
    }
    // A shell function body `f() { … }` is split here: its commands are judged as ordinary calls (with `"$@"` as
    // written), so a wrapper around the engine is judged by its definition, and an unknown call fails closed.
    if (c === '{' || c === '}') {
      if (hasCur) {
        lit(c);
        continue;
      }
      endSegment(i);
      if (c === '{' && /\s/.test(input[i + 1] ?? ' ')) pushFrame('brace');
      else if (c === '}') popFrame('brace');
      continue;
    }
    if (c === ' ' || c === '\t') {
      endWord();
      continue;
    }
    lit(c);
  }
  endSegment(input.length);
  // An if, loop or case left open: the shell would not run the line as the guard read it.
  if (frames.some((f) => f.kind === 'if' || f.kind === 'loop' || f.kind === 'case')) scan.unterminated = true;
  while (levels.length) closePipeline(levels.pop());
  return { segments, intervals, unterminated: scan.unterminated };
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
 * would show. The result is always a suffix of the input words.
 */
function unwrap(words) {
  let w = [...words];
  let wrapped = false;
  const via = [];
  for (let guard = 0; guard < 12 && w.length; guard++) {
    const head = baseName(w[0]);
    if (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(w[0])) {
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
        if (w[k] === '--') {
          k++;
          break;
        }
        // An option that takes a value in the next word (`-a list`, `-0a list`, `--arg-file list`): the value is no command.
        const cluster = /^-([^-]+)$/.exec(w[k]);
        const shortValue = cluster && /[IdEsLnPa]$/.test(cluster[1]) && !/[IdEsLnPa]/.test(cluster[1].slice(0, -1));
        if (shortValue || /^--(arg-file|delimiter|max-args|max-procs|max-chars|process-slot-var)$/.test(w[k])) k++;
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

// ---------------------------------------------------------------- shell variables (fail-safe tracking)

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=(.*)$/s;
const DECLARATIONS = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
// A value the guard may run as a command word: no $, backquote or parenthesis, or exactly `${X:-literal}` (as before).
const DEFAULT_LITERAL = /^\$\{[A-Za-z_][A-Za-z0-9_]*:?-([A-Za-z0-9_./+-]*)\}$/;
const headLiteral = (text) => !/[$`()]/.test(text) || DEFAULT_LITERAL.test(text);
const UNKNOWN = Object.freeze({ u: true, hints: [] });
const ENVIRONMENT = Object.freeze({ vals: [], env: true, pure: true });

/**
 * An UNKNOWN value that remembers literals it may hold (`a=(x .env)`: ${a[1]} is UNKNOWN, but may be .env). The hints
 * never make a value known; they only let the secret checks deny what they would deny for the plain literal.
 */
function unknownWith(...lists) {
  const hints = [...new Set(lists.flat())].filter((h) => h.length <= MAX_VALUE);
  return hints.length && hints.length <= MAX_CANDIDATES ? { u: true, hints } : UNKNOWN;
}
const hintsOf = (st) => (st.u ? st.hints || [] : st.vals);

/** The variable state shared by one command line and everything nested in it. */
function newScope() {
  return { vars: new Map(), sticky: new Set(), ifs: false, version: 0, seen: new Set() };
}

function lookup(scope, name) {
  const st = scope.vars.get(name);
  if (!st) return ENVIRONMENT;
  if (scope.ifs) return unknownWith(hintsOf(st));
  return st;
}

/** Union of two value states (a conditional or repeated assignment): UNKNOWN past MAX_CANDIDATES alternatives. */
function unionState(a, b) {
  if (a.u || b.u) return unknownWith(hintsOf(a), hintsOf(b));
  const vals = [...new Set([...a.vals, ...b.vals])];
  if (vals.length > MAX_CANDIDATES) return unknownWith(vals);
  return { vals, env: a.env || b.env, pure: a.pure && b.pure };
}

/** Assign a state to a name: `kill` (an unconditional assignment) replaces it, otherwise it joins what may be there. */
function define(scope, name, state, kill) {
  scope.version++;
  const old = scope.vars.get(name) || ENVIRONMENT;
  if (scope.sticky.has(name)) {
    scope.vars.set(name, unknownWith(hintsOf(old), hintsOf(state)));
    return;
  }
  if (state.u) {
    scope.vars.set(name, kill ? state : unknownWith(hintsOf(old), hintsOf(state)));
    return;
  }
  const fresh = { vals: state.vals, env: false, pure: state.pure };
  scope.vars.set(name, kill ? fresh : unionState(old, fresh));
}

/**
 * The alternatives of one expansion piece: { vals, env (an environment variable or positional parameter stays as written),
 * subst (a substitution stays as written), pure (only head-literal values) } or UNKNOWN (with hints).
 */
function resolvePart(p, scope, level) {
  if (typeof p === 'string') return { vals: [p], env: false, pure: true };
  if (level > MAX_EXPANSION_DEPTH) return UNKNOWN;
  switch (p.type) {
    case 'var': {
      const st = lookup(scope, p.name);
      if (st.u) return st;
      return { vals: st.env ? [...st.vals, p.raw] : st.vals, env: st.env, pure: st.pure };
    }
    case 'special': return { vals: [p.raw], env: true, pure: false };
    case 'subst': case 'proc': return { vals: [p.type === 'proc' ? '<(…)' : `$(${p.text})`], env: false, subst: true, pure: false };
    case 'brace': return resolveBrace(p, scope, level);
    case 'array': {
      // Arrays are UNKNOWN; their literal elements are remembered as hints.
      const hints = [];
      for (const e of p.elements || []) {
        if (!e.meta) hints.push(e.word);
        else hints.push(...hintsOf(expandParts(e.meta.parts, scope, level + 1)));
        if (hints.length > MAX_CANDIDATES) return UNKNOWN;
      }
      return unknownWith(hints);
    }
    default: return UNKNOWN;
  }
}

/** `${NAME}`, `${NAME<op>word}` for the operators - := + ? (with or without :), `${1}`; anything else is UNKNOWN. */
function resolveBrace(p, scope, level) {
  if (/^([0-9]+|[@*#?$!-])$/.test(p.text)) return { vals: [p.raw], env: true, pure: false };
  const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-=+?])([^]*))?$/.exec(p.text);
  if (!m) {
    // ${a[1]}, ${A%x}, ${#A}, ${!A}, ${A:1} …: UNKNOWN, with the hints of the variable it names.
    const named = /^[!#]?([A-Za-z_][A-Za-z0-9_]*)/.exec(p.text);
    return named ? unknownWith(hintsOf(lookup(scope, named[1]))) : UNKNOWN;
  }
  const [, name, op, operand] = m;
  if (!op) return resolvePart({ type: 'var', name, raw: p.raw }, scope, level);
  const base = lookup(scope, name);
  if (op.endsWith('?')) {
    if (base.u) return base;
    return { vals: base.env ? [...base.vals, p.raw] : base.vals, env: base.env, pure: base.pure };
  }
  p.operandParts ||= wordParts(operand);
  const arg = expandParts(p.operandParts, scope, level + 1);
  if (arg.u) return unknownWith(hintsOf(arg), op.endsWith('+') ? [] : hintsOf(base));
  if (op.endsWith('+')) {
    // `${X:+word}` is word or nothing, whatever X holds.
    return { vals: [...new Set([...arg.vals, ''])], env: arg.env, subst: arg.subst, pure: arg.pure };
  }
  // `${X:-word}` / `${X:=word}`: X's value, or the word when X is unset (an environment variable is assumed unset).
  if (base.u) return unknownWith(hintsOf(base), arg.vals);
  const vals = [...new Set([...base.vals, ...arg.vals])];
  if (vals.length > MAX_CANDIDATES) return unknownWith(vals);
  if (op.endsWith('=')) define(scope, name, arg.subst || arg.env ? unknownWith(arg.vals) : { vals: arg.vals, pure: arg.pure }, false);
  return { vals, env: arg.env, subst: arg.subst, pure: base.pure && arg.pure && !arg.env && !arg.subst };
}

/**
 * The candidate values of a word (its pieces concatenated): { vals, env, subst, pure }, or UNKNOWN when a piece is
 * UNKNOWN (its hints concatenated the same way) or past the caps.
 */
function expandParts(parts, scope, level = 0) {
  let cands = [''];
  let env = false;
  let subst = false;
  let pure = true;
  let unknown = false;
  for (const p of parts) {
    let r = resolvePart(p, scope, level);
    if (r.u) {
      if (!r.hints?.length) return UNKNOWN;
      unknown = true;
      r = { vals: r.hints, pure: false };
    }
    env ||= Boolean(r.env);
    subst ||= Boolean(r.subst);
    pure &&= r.pure;
    if (r.vals.length === 1) {
      const v = r.vals[0];
      for (let k = 0; k < cands.length; k++) {
        cands[k] += v;
        if (cands[k].length > MAX_VALUE) return UNKNOWN;
      }
      continue;
    }
    if (!r.vals.length || cands.length * r.vals.length > MAX_CANDIDATES) return UNKNOWN;
    const next = [];
    for (const c of cands) {
      for (const v of r.vals) {
        if (c.length + v.length > MAX_VALUE) return UNKNOWN;
        next.push(c + v);
      }
    }
    cands = next;
  }
  return unknown ? unknownWith(cands) : { vals: cands, env, subst, pure };
}

/** The value an assignment word gives its name (UNKNOWN for arrays, elements, +=, substitutions and environment values). */
function assignedState(word, meta, scope) {
  const m = ASSIGN.exec(word);
  if (!m) return UNKNOWN;
  const text = m[4];
  let r;
  if (!meta) r = { vals: [text], pure: headLiteral(text) };
  else {
    // The value's pieces: the word's pieces after the `name=` prefix (which is always literal text).
    const parts = [];
    let skip = word.length - text.length;
    for (const p of meta.parts) {
      if (skip > 0 && typeof p === 'string') {
        if (p.length > skip) parts.push(p.slice(skip));
        skip = Math.max(0, skip - p.length);
        continue;
      }
      if (skip > 0) return UNKNOWN; // an expansion inside the name: not an assignment the guard understands
      parts.push(p);
    }
    r = expandParts(parts, scope);
    if (r.u) return r;
    if (r.env || r.subst) return unknownWith(r.vals.filter((v) => !/[$`]/.test(v)));
    r = { vals: r.vals, pure: headLiteral(text) };
  }
  // An array element (`a[1]=x`) or an append (`A+=x`) is UNKNOWN; its literal value is a hint.
  return m[2] || m[3] ? unknownWith(r.vals) : r;
}

const READ_VALUE_FLAGS = /^-[dinNptu]$/;
/** Names a command sets to values the guard cannot know (read, mapfile, printf -v, getopts) and arrays it declares. */
function unknownTargets(words) {
  const head = words[0];
  const args = words.slice(1);
  const out = [];
  if (head === 'read') {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-a') out.push(args[++i]);
      else if (READ_VALUE_FLAGS.test(args[i])) i++;
      else if (!args[i].startsWith('-')) out.push(args[i]);
    }
    if (!out.length) out.push('REPLY');
  } else if (head === 'mapfile' || head === 'readarray') {
    const names = [];
    for (let i = 0; i < args.length; i++) {
      if (/^-[dnOsuCc]$/.test(args[i])) i++;
      else if (!args[i].startsWith('-')) names.push(args[i]);
    }
    out.push(names.at(-1) || 'MAPFILE');
  } else if (head === 'printf') {
    const i = args.indexOf('-v');
    if (i !== -1) out.push(args[i + 1]);
  } else if (head === 'getopts') {
    out.push(args[1]);
  }
  return out.filter((x) => x && /^[A-Za-z_][A-Za-z0-9_]*$/.test(x));
}

/** Names assigned inside a loop or function body may hold any value on a later pass: they are UNKNOWN everywhere. */
function prescan(segments, scope) {
  for (const seg of segments) {
    if (/(?:^|[^\w$])IFS\+?=/.test(seg.raw)) scope.ifs = true;
    if (!seg.loopy) continue;
    for (const m of seg.raw.matchAll(/(?:^|[^\w$])([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/g)) scope.sticky.add(m[1]);
    for (const m of seg.raw.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):?=/g)) scope.sticky.add(m[1]);
    if ((seg.words[0] === 'for' || seg.words[0] === 'select') && seg.header && seg.words[1]) scope.sticky.add(seg.words[1]);
  }
}

/** Process the assignments a segment makes, in order. */
function assignFrom(seg, scope, kill) {
  const { words, metas } = seg;
  if (!words.length) return;
  if (seg.header && (words[0] === 'for' || words[0] === 'select')) {
    const name = words[1];
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
    const list = words[2] === 'in' ? words.slice(3) : null;
    const literal = words[0] === 'for' && list && list.length > 0 && list.length <= MAX_CANDIDATES && list.every((_, k) => !metas[k + 3]);
    const hints = (list || []).filter((_, k) => !metas[k + 3]);
    define(scope, name, literal ? { vals: list, pure: list.every(headLiteral) } : unknownWith(hints), kill);
    return;
  }
  let transform = false;
  if (DECLARATIONS.has(words[0])) {
    let start = 1;
    while (start < words.length && words[start].startsWith('-')) {
      if (/[aAnilu]/.test(words[start].slice(1))) transform = true;
      start++;
    }
    for (let k = start; k < words.length; k++) {
      const m = ASSIGN.exec(words[k]);
      if (m) {
        const st = assignedState(words[k], metas[k], scope);
        define(scope, m[1], transform ? unknownWith(hintsOf(st)) : st, kill);
      } else if (transform && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[k])) define(scope, words[k], UNKNOWN, kill);
    }
    return;
  }
  if (words.every((w, k) => ASSIGN.test(w) && !(metas[k] && typeof metas[k].parts[0] !== 'string'))) {
    for (let k = 0; k < words.length; k++) define(scope, ASSIGN.exec(words[k])[1], assignedState(words[k], metas[k], scope), kill);
    return;
  }
  for (const name of unknownTargets(words)) define(scope, name, UNKNOWN, kill);
}

/** Split the candidates of an expanded argument into the words they may become. */
const splitVals = (vals) => vals.flatMap((v) => v.split(/\s+/).filter(Boolean));

/**
 * Flatten a command line into segments, following $(), backticks, <( ), bash -c, eval,
 * su -c, cmd /c, powershell -Command, find -exec. Segments nested deeper than the limit
 * are reported with depthExceeded so the policy can refuse to guess.
 */
export function parseCommand(command, depth = 0, { powershell = false, nested: inSubst = false, fromWrapper = false, loneSubst = false, wrapperHead = '', scope = newScope() } = {}) {
  if (depth > MAX_DEPTH) return [{ words: [], redirects: [], raw: String(command), heredocs: [], herestring: null, piped: false, wrapped: false, via: [], depthExceeded: true, nested: inSubst, pipeline: [] }];
  const ps = powershell;
  const { segments, intervals, unterminated } = tokenize(String(command ?? ''), ps);
  if (!ps) prescan(segments, scope);
  // pipeEnd[k]: the end (exclusive) of the outermost pipeline that segment k belongs to.
  const pipeEnd = new Array(segments.length);
  {
    const ends = new Array(segments.length + 1).fill(0);
    for (const [a, b] of intervals) if (a < segments.length) ends[a] = Math.max(ends[a], b);
    let reach = 0;
    for (let k = 0; k < segments.length; k++) {
      reach = Math.max(reach, ends[k]);
      pipeEnd[k] = reach > k + 1 ? reach : k + 1;
    }
  }
  const stages = new Array(segments.length);
  const out = [];
  const tail = [];
  segments.forEach((seg, k) => {
    let words = seg.words;
    let infos = seg.metas.map(() => null);
    let expanded = null;
    let headUnknown = false;
    const resolvedInputs = [];
    let unknownInput = null;
    if (!ps) {
      // Head: a lone `$A` / `${A}` / `${A:-lit}` whose only value is a literal is run as that literal (as before).
      const hm = seg.metas[0];
      if (hm && hm.parts.length === 1 && ['var', 'brace'].includes(hm.parts[0].type)) {
        const r = resolvePart(hm.parts[0], scope, 0);
        const value = !r.u && !r.env && !r.subst && r.pure && r.vals.length === 1 ? r.vals[0].trim() : '';
        if (r.u) headUnknown = true;
        if (value) {
          const split = value.split(/\s+/);
          words = [...split, ...words.slice(1)];
          infos = [...split.map(() => null), ...infos.slice(1)];
          expanded = hm.parts[0].name || hm.parts[0].text;
        }
      } else if (hm && seg.metas[0].parts.some((p) => typeof p !== 'string' && p.type !== 'special' && p.type !== 'subst')) {
        if (expandParts(hm.parts, scope).u) headUnknown = true;
      }
      // Arguments: what each may expand to (for the secret checks), and whether the guard can know at all.
      const shift = words.length - seg.words.length;
      for (let j = 1; j < seg.words.length; j++) {
        const meta = seg.metas[j];
        if (!meta) continue;
        const r = expandParts(meta.parts, scope);
        const substTexts = meta.parts.filter((p) => typeof p !== 'string' && p.type === 'subst').map((p) => p.text);
        const info = { unknown: Boolean(r.u), resolved: null, cands: null, substs: substTexts };
        if (r.u) {
          if (r.hints.length) info.resolved = splitVals(r.hints);
        } else if (r.vals.length !== 1 || r.vals[0] !== seg.words[j]) {
          info.resolved = splitVals(r.vals);
          info.cands = r.vals;
        }
        infos[j + shift] = info;
      }
      seg.redirects.forEach((rd, j) => {
        const meta = seg.redirectMetas[j];
        if (!meta || rd.op === '<<' || rd.op === '<<-') return;
        const r = expandParts(meta.parts, scope);
        const unknown = r.u || meta.parts.some((p) => typeof p !== 'string' && p.type === 'special');
        if (unknown) unknownInput ||= rd.target;
        const vals = r.u ? r.hints || [] : r.vals;
        if (/^\d*<$/.test(rd.op) && (vals.length !== 1 || vals[0] !== rd.target)) resolvedInputs.push(...vals);
      });
      if (seg.herestringMeta && expandParts(seg.herestringMeta.parts, scope).u) unknownInput ||= seg.herestring;
      // Assignments take effect after the command's own words are expanded. Only an unconditional assignment at the top
      // level replaces a value; inside a subshell, a substitution, a branch, a pipeline or after && / || it joins it.
      const sepAfter = segments[k + 1]?.sepBefore;
      const kill = depth === 0 && !seg.cond && !['&&', '||', '|'].includes(seg.sepBefore) && sepAfter !== '|' && sepAfter !== '&';
      assignFrom(seg, scope, kill);
    }
    const { words: uw, wrapped, via } = unwrap(words);
    const offset = words.length - uw.length;
    const argInfos = infos.slice(offset + 1);
    const headInfo = infos[offset];
    // A command word with a variable, substitution or backquote names no command until it runs. The text of an eval body
    // that is one substitution (`eval "$(cat x)"`) is judged by eval's own rule instead.
    const lone = fromWrapper && loneSubst && wrapperHead === 'eval';
    const unresolvedHead = (offset === 0 && headUnknown) || Boolean(headInfo?.unknown)
      || (!ps && /[$`]/.test(uw[0] ?? '') && !/^\$env:/i.test(uw[0]) && !lone);
    const resolvedArgs = argInfos.some((x) => x?.resolved) ? argInfos.flatMap((x, j) => x?.resolved || [uw[j + 1]]) : null;
    const unknownAt = argInfos.findIndex((x) => x?.unknown);
    const substArgs = argInfos.flatMap((x) => x?.substs || []);
    const outSeg = {
      words: uw, redirects: seg.redirects, raw: seg.raw, heredocs: seg.heredocs, herestring: seg.herestring, piped: seg.piped,
      wrapped, via, nested: inSubst, unresolvedHead, resolvedArgs, synthetic: seg.synthetic,
    };
    if (expanded) outSeg.expanded = expanded;
    if (resolvedInputs.length) outSeg.resolvedInputs = resolvedInputs;
    if (unknownAt !== -1) outSeg.unknownArg = uw[unknownAt + 1];
    if (unknownInput !== null) outSeg.unknownInput = unknownInput;
    if (substArgs.length) outSeg.substArgs = substArgs;
    if (unterminated) outSeg.unterminated = true;
    if (seg.header) outSeg.header = true;
    if (seg.keyword) outSeg.keyword = true;
    stages[k] = { head: uw.length ? baseName(uw[0]) : '', via };
    const end = pipeEnd[k];
    Object.defineProperty(outSeg, 'pipeline', { get: () => stages.slice(k + 1, end), enumerable: false });
    out.push(outSeg);
    const head = uw.length ? baseName(uw[0]) : '';
    const inner = (text, ps2 = false) => out.push(...parseCommand(text, depth + 1, {
      powershell: ps2, nested: inSubst, fromWrapper: true, loneSubst: /^\s*(\$\([^]*\)|`[^`]*`)\s*$/.test(text), wrapperHead: head, scope,
    }));
    // A shell's -c script built by the outer shell from a substitution or an UNKNOWN value names no command the guard
    // can read; a literal variable's values are each judged.
    const shellScript = (j) => {
      const info = argInfos[j - 1];
      if (info && (info.unknown || info.substs.length)) {
        out.push({ ...outSeg, words: [uw[j]], unresolvedHead: true, unknownScript: true, via: [], wrapped: false, nested: inSubst, resolvedArgs: null, pipeline: [] });
      } else if (info?.cands) {
        for (const v of info.cands) inner(v);
      } else inner(uw[j]);
    };
    if (SHELLS.has(head) || head === 'su' || head === 'script') {
      const idx = uw.findIndex((w, j) => j > 0 && /^-[a-z]*c[a-z]*$/.test(w));
      if (idx !== -1 && uw[idx + 1]) shellScript(idx + 1);
    } else if (head === 'eval' && uw.length > 1) {
      inner(uw.slice(1).join(' '));
    } else if (head === 'cmd') {
      const idx = uw.findIndex((w) => /^\/[ck]$/i.test(w));
      if (idx !== -1) inner(uw.slice(idx + 1).join(' '));
    } else if (head === 'powershell' || head === 'pwsh') {
      const idx = uw.findIndex((w) => /^-(c|command)$/i.test(w));
      if (idx !== -1 && uw[idx + 1]) inner(uw.slice(idx + 1).join(' '), true);
    } else if (head === 'iex' || head === 'invoke-expression') {
      if (uw.length > 1) inner(uw.slice(1).join(' '), true);
    } else if (head === 'find') {
      const idx = uw.findIndex((w) => w === '-exec' || w === '-execdir' || w === '-ok' || w === '-okdir');
      if (idx !== -1) {
        const stop = uw.findIndex((w, j) => j > idx && (w === ';' || w === '+' || w === '\\;'));
        inner(uw.slice(idx + 1, stop === -1 ? undefined : stop).join(' '));
      }
    }
    // Substitutions run where their command runs (with the values known there); their segments are listed after this
    // level's own, as before. A body seen before with the same variable values is judged once.
    for (const s of seg.substs) {
      const key = `${ps}|${depth}|${scope.version}|${s.text}`;
      if (scope.seen.has(key)) continue;
      scope.seen.add(key);
      tail.push(...parseCommand(s.text, depth + 1, { powershell: ps, nested: true, scope }));
    }
  });
  out.push(...tail);
  return out;
}
