// Public event templates. Every word in a template comes from the fixed allowlist in words.mjs (or is an
// identifier made only of such words); any other token becomes <*>, a key=value value is always dropped, and
// the first secret-like word (password, token, cookie, session, key, auth, ...) cuts the rest as <redacted>.
import { WORDS } from './words.mjs';

const PH = '<*>';
const CUT = '<redacted>';
const MAX_INPUT = 2000;
const MAX_TOKENS = 48;
const RUN_RE = /[\p{L}\p{N}]+/gu;
const PART_RE = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+|[^A-Za-z\d]+/g;
const WORD_CHAR_RE = /[\p{L}\p{N}_$.'-]/u;
const PUNCT = new Set('=:,;()[]{}!?#*+|&~^'.split(''));
const PATH_CHARS = new Set(['/', '\\', '@']);
const pathAt = (str, j) => PATH_CHARS.has(str[j]) || (str[j] === '%' && /^%[0-9A-Fa-f]{2}/.test(str.slice(j, j + 3)));
const QUOTES = new Set(['"', '`', "'"]);

// A run containing one of these anywhere is a secret-like key.
const HINT_SUBSTR = ['password', 'passwd', 'passwort', 'passphrase', 'passcode', 'secret', 'token', 'cookie', 'sess', 'credential',
  'bearer', 'apikey', 'privatekey', 'jwt', 'csrf', 'xsrf', 'pwd', 'authoriz', 'authoris', 'signature', 'kennwort', 'contrase',
  'senha', 'wachtwoord', 'senord', 'hasło', 'haslo', 'parola', 'şifre', 'sifre', 'пароль', 'パスワード', '密码', '密碼', '비밀번호'];
// A camelCase/snake_case/digit part equal to one of these is a secret-like key.
const HINT_EXACT = new Set(['pw', 'pass', 'sid', 'key', 'keys', 'sig', 'auth', 'otp', 'pin', 'cred', 'creds', 'mdp', 'sas', 'hmac']);
const NOT_HINT = new Set(['keyerror', 'passed', 'passing', 'passes', 'passive', 'passenger', 'passage', 'bypass', 'bypassed', 'compass']);
const CONTRACTIONS = new Set(['cant', 'dont', 'doesnt', 'isnt', 'wasnt', 'couldnt', 'wouldnt', 'shouldnt', 'didnt', 'hasnt', 'havent',
  'arent', 'werent', 'wont', 'its', 'thats', 'theres', 'lets', 'cannot']);

function isHint(run) {
  const low = run.toLowerCase();
  if (NOT_HINT.has(low)) return false;
  for (const s of HINT_SUBSTR) if (low.includes(s)) return true;
  for (const p of run.match(PART_RE) ?? []) {
    const w = p.toLowerCase();
    if (HINT_EXACT.has(w) || w.startsWith('cred')) return true;
    if (w.length > 4 && !NOT_HINT.has(w) && (w.startsWith('pass') || w.endsWith('pass') || w.endsWith('key'))) return true;
  }
  return false;
}

function known(w) {
  if (WORDS.has(w)) return true;
  if (w.length > 3 && w.endsWith('s') && WORDS.has(w.slice(0, -1))) return true;
  if (w.length > 4 && w.endsWith('es') && WORDS.has(w.slice(0, -2))) return true;
  if (w.length > 4 && w.endsWith('ed') && (WORDS.has(w.slice(0, -2)) || WORDS.has(w.slice(0, -1)))) return true;
  if (w.length > 5 && w.endsWith('ing') && (WORDS.has(w.slice(0, -3)) || WORDS.has(`${w.slice(0, -3)}e`))) return true;
  return false;
}

// One identifier segment (no . _ $ -): a single letter, or camelCase parts that are all allowlisted words.
function allowedSegment(seg) {
  if (seg.includes("'")) {
    if (CONTRACTIONS.has(seg.replace(/'/g, '').toLowerCase())) return true;
    const p = seg.split("'");
    return p.length === 2 && p[1].toLowerCase() === 's' && allowedSegment(p[0]);
  }
  if (!/^[A-Za-z]+$/.test(seg)) return false;
  if (seg.length === 1) return true;
  const parts = seg.match(PART_RE);
  return parts.every((p) => p.length >= 2 && known(p.toLowerCase()));
}

// A word piece such as java.lang.NullPointerException or order-service-7f9c: each segment is kept or becomes <*>.
function wordTokens(piece) {
  const out = [];
  const lead = /^[.'-]+/.exec(piece);
  const trail = /[.'-]+$/.exec(piece);
  const core = piece.slice(lead ? lead[0].length : 0, trail && trail.index >= (lead ? lead[0].length : 0) ? trail.index : piece.length);
  if (lead && lead[0].includes('-')) out.push('-');
  let variable = false;
  const segs = [];
  let sep = '';
  for (const seg of core.split(/([._$-])/)) {
    if (seg === '') continue;
    if (seg.length === 1 && '._$-'.includes(seg)) {
      sep += seg;
      continue;
    }
    const ok = allowedSegment(seg);
    if (!ok) variable = true;
    const t = ok ? seg : PH;
    if (t === PH && segs.length && segs[segs.length - 1].t === PH) {
      sep = '';
      continue;
    }
    segs.push({ sep: segs.length ? sep : '', t });
    sep = '';
  }
  const text = segs.map((x) => x.sep + x.t).join('');
  if (text) out.push(text);
  if (trail && trail.index >= (lead ? lead[0].length : 0) && trail[0].includes('.')) out.push('.');
  return { out, variable };
}

// Returns { text, cut, variable }: cut = a secret-like key ended the template, variable = some token was replaced.
function templateOf(input) {
  let s = String(input ?? '');
  if (s.length > MAX_INPUT) s = s.slice(0, MAX_INPUT);
  let cut = -1;
  let hintRun = null;
  RUN_RE.lastIndex = 0;
  for (let m; (m = RUN_RE.exec(s)) !== null;) {
    if (isHint(m[0])) {
      cut = m.index;
      hintRun = m[0];
      break;
    }
  }
  const head = cut >= 0 ? s.slice(0, cut) : s;
  const toks = [];
  let variable = false;
  let sp = false;
  const push = (t, space) => {
    const last = toks[toks.length - 1];
    if (t === PH && last && last.t === PH) return;
    toks.push({ t, sp: space });
  };
  const ws = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
  const toSpace = (from) => {
    let j = from;
    while (j < head.length && !ws(head[j])) j++;
    return j;
  };
  let afterEq = false;
  let i = 0;
  while (i < head.length) {
    const ch = head[i];
    if (ws(ch)) {
      sp = true;
      afterEq = false;
      i += 1;
      continue;
    }
    const wordQuote = ch === "'" && i > 0 && /[A-Za-z]/.test(head[i - 1]) && /[A-Za-z]/.test(head[i + 1] ?? '');
    if (QUOTES.has(ch) && !wordQuote) {
      const j = head.indexOf(ch, i + 1);
      i = j < 0 ? head.length : j + 1;
      push(PH, sp);
      variable = true;
      sp = false;
      afterEq = false;
      continue;
    }
    if (afterEq) {
      i = toSpace(i);
      push(PH, sp);
      variable = true;
      sp = false;
      afterEq = false;
      continue;
    }
    let j = i;
    while (j < head.length && WORD_CHAR_RE.test(head[j]) && !(head[j] === "'" && !(/[A-Za-z]/.test(head[j - 1] ?? '') && /[A-Za-z]/.test(head[j + 1] ?? '')))) j++;
    if (j > i) {
      if (j < head.length && (pathAt(head, j) || (head[j] === ':' && head.startsWith('//', j + 1)))) {
        i = toSpace(j);
        push(PH, sp);
        variable = true;
      } else {
        const w = wordTokens(head.slice(i, j));
        if (w.variable) variable = true;
        w.out.forEach((t, k) => push(t, k === 0 ? sp : false));
        i = j;
      }
      sp = false;
      continue;
    }
    if (pathAt(head, i)) {
      i = toSpace(i);
      push(PH, sp);
      variable = true;
    } else {
      if (PUNCT.has(ch)) push(ch, sp);
      if (ch === '=' && i + 1 < head.length && !ws(head[i + 1]) && head[i + 1] !== '=') afterEq = true;
      i += 1;
    }
    sp = false;
  }
  if (cut >= 0) {
    const last = toks[toks.length - 1];
    const space = cut > 0 && (ws(s[cut - 1]) || '_-$'.includes(s[cut - 1]) || (last !== undefined && last.t === PH));
    push(allowedSegment(hintRun) ? hintRun : PH, space);
    push(CUT, true);
  }
  let capped = toks;
  if (toks.length > MAX_TOKENS) {
    capped = toks.slice(0, MAX_TOKENS);
    if (capped[capped.length - 1].t !== PH) capped.push({ t: PH, sp: true });
    variable = true;
  }
  const text = capped.map((t, k) => (k > 0 && t.sp ? ` ${t.t}` : t.t)).join('');
  if (!validTemplate(text)) return { text: cut >= 0 ? `${PH} ${CUT}` : PH, cut: cut >= 0, variable: true };
  return { text, cut: cut >= 0, variable };
}

// True when every word of `s` is allowlisted or a placeholder: the check run on every template before output.
function validTemplate(s) {
  if (typeof s !== 'string' || s.length > 4 * MAX_INPUT) return false;
  for (const chunk of s.split(' ')) {
    const rest = chunk.split(PH).join(' ').split(CUT).join(' ');
    if (/[^A-Za-z.'_$=:,;()[\]{}!?#*+|&~^ -]/.test(rest)) return false;
    for (const seg of rest.split(/[^A-Za-z']+/)) if (seg !== '' && !allowedSegment(seg.replace(/^'+|'+$/g, '')) && seg.replace(/'/g, '') !== '') return false;
  }
  return true;
}

export { templateOf, validTemplate, isHint, allowedSegment, PH, CUT };
