// Public event templates. A whitespace-separated token is kept only when, without its edge punctuation, it is one
// word of the fixed allowlist in words.mjs (lower case, Capitalised or ALL CAPS, 2+ letters); any other token becomes
// <*>. The value after key=, key = or key: is dropped to the end of its field, and the first secret-like word
// (password, token, cookie, session, key, auth, ...) cuts the rest as <redacted>.
import { WORDS, NOT_WORDS } from './words.mjs';

const PH = '<*>';
const CUT = '<redacted>';
const MAX_INPUT = 2000;
const MAX_TOKENS = 48;
const RUN_RE = /[\p{L}\p{N}]+/gu;
const PART_RE = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+|[^A-Za-z\d]+/g;
// stripped from both ends of a token; of these, SHOWN characters are written to the template
const EDGE = new Set('()[]{}<>,;:.!?*#+|&~^-\'"`'.split(''));
const SHOWN = new Set('()[]{},;:.!?#*+|&~^-'.split(''));
// a key=value pair after the value being dropped: the next field starts there
const KEY_EQ_AT_RE = /[A-Za-z][\w.-]*=/y;

// A run containing one of these anywhere is a secret-like key.
const HINT_SUBSTR = ['password', 'passwd', 'passwort', 'passphrase', 'passcode', 'secret', 'token', 'cookie', 'sess', 'credential',
  'bearer', 'apikey', 'privatekey', 'jwt', 'csrf', 'xsrf', 'pwd', 'authoriz', 'authoris', 'signature', 'kennwort', 'contrase',
  'senha', 'wachtwoord', 'senord', 'hasło', 'haslo', 'parola', 'şifre', 'sifre', 'пароль', 'パスワード', '密码', '密碼', '비밀번호'];
// A camelCase/snake_case/digit part equal to one of these is a secret-like key.
const HINT_EXACT = new Set(['pw', 'pass', 'sid', 'key', 'keys', 'sig', 'auth', 'otp', 'pin', 'cred', 'creds', 'mdp', 'sas', 'hmac']);
const NOT_HINT = new Set(['keyerror', 'passed', 'passing', 'passes', 'passive', 'passenger', 'passage', 'bypass', 'bypassed', 'compass']);
const CONTRACTIONS = new Set(['cant', 'dont', 'doesnt', 'isnt', 'wasnt', 'couldnt', 'wouldnt', 'shouldnt', 'didnt', 'hasnt', 'havent',
  'arent', 'werent', 'wont', 'its', 'thats', 'theres', 'lets', 'cannot']);
// Every hint (lower-cased) contains one of these; text without any is not scanned run by run.
const HINT_ANY_RE = new RegExp([...HINT_SUBSTR, ...HINT_EXACT, 'cred', 'pass', 'key'].join('|'), 'u');

function isHint(run) {
  const low = run.toLowerCase();
  if (!HINT_ANY_RE.test(low) || NOT_HINT.has(low)) return false;
  for (const s of HINT_SUBSTR) if (low.includes(s)) return true;
  for (const p of run.match(PART_RE) ?? []) {
    const w = p.toLowerCase();
    if (HINT_EXACT.has(w) || w.startsWith('cred')) return true;
    if (w.length > 4 && !NOT_HINT.has(w) && (w.startsWith('pass') || w.endsWith('pass') || w.endsWith('key'))) return true;
  }
  return false;
}

// Disguised secret words: look-alike letters, fullwidth or styled forms (NFKD), accents, zero-width and other format
// characters, and \uXXXX, \u{X}, \xXX, \NNN (octal), &#N;, &#xX; and %XX escapes (also escaped twice, %2573). Only a
// token with one of these is normalised.
const DISGUISE_RE = /[^\x00-\x7f]|\\[ux0-3]|&#|%[0-9a-fA-F]{2}/;
const ESCAPE_RE = /\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})|&#[xX]([0-9a-fA-F]{1,6});?|&#(\d{1,7});?|%([0-9a-fA-F]{2})|\\([0-3][0-7]{2})/g;
const MAX_UNESCAPE = 4;
const MARK_RE = /[\p{Cf}\p{Mn}\p{Me}]/gu;
const CONFUSABLE = new Map(Object.entries({
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', ѕ: 's', і: 'i',
  ї: 'i', ј: 'j', ԁ: 'd', ԛ: 'q', ԝ: 'w', һ: 'h', ӏ: 'l', ɡ: 'g', ı: 'i', ȷ: 'j', ɑ: 'a', ɩ: 'i',
  α: 'a', β: 'b', ε: 'e', η: 'n', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', γ: 'y', ω: 'w',
  ᴀ: 'a', ʙ: 'b', ᴄ: 'c', ᴅ: 'd', ᴇ: 'e', ꜰ: 'f', ɢ: 'g', ʜ: 'h', ɪ: 'i', ᴊ: 'j', ᴋ: 'k', ʟ: 'l', ᴍ: 'm', ɴ: 'n',
  ᴏ: 'o', ᴘ: 'p', ʀ: 'r', ꜱ: 's', ᴛ: 't', ᴜ: 'u', ᴠ: 'v', ᴡ: 'w', ʏ: 'y', ᴢ: 'z',
}));

function unescapeCode(m, braced, u4, x2, hex, dec, pct, oct) {
  const code = oct !== undefined ? parseInt(oct, 8) : parseInt(braced ?? u4 ?? x2 ?? hex ?? pct ?? dec, dec !== undefined ? 10 : 16);
  return code <= 0x10ffff ? String.fromCodePoint(code) : m;
}

// Per-character fold (NFKD, marks dropped, lower case, look-alikes), remembered for the characters of this run.
const CHAR_FOLD = new Map();
const CHAR_FOLD_MAX = 8192;
const NON_ASCII_G = /[^\x00-\x7f]/gu;

function foldChar(ch) {
  let f = CHAR_FOLD.get(ch);
  if (f === undefined) {
    f = '';
    for (const c of ch.normalize('NFKD').replace(MARK_RE, '').toLowerCase()) f += CONFUSABLE.get(c) ?? c;
    if (CHAR_FOLD.size < CHAR_FOLD_MAX) CHAR_FOLD.set(ch, f);
  }
  return f;
}

function foldDisguise(token) {
  let s = token;
  if (/[\\&%]/.test(s)) {
    for (let k = 0; k < MAX_UNESCAPE; k++) {
      const next = s.replace(ESCAPE_RE, unescapeCode);
      if (next === s) break;
      s = next;
    }
  }
  return s.replace(NON_ASCII_G, foldChar).toLowerCase();
}

// Digit and symbol swaps (p@ssword, pa55word, s3cret, t0ken): only a run of 5-24 letters, digits, @ and $ with at least
// two letters is folded, and only these long secret words count, so ids and hex never match.
const LEET_TOKEN_RE = /[A-Za-z][\d@$]|[\d@$][A-Za-z]/;
const LEET_RUN_RE = /[A-Za-z\d@$]{5,24}/g;
const LEET_WORDS = ['password', 'passwd', 'passwort', 'passphrase', 'passcode', 'secret', 'token', 'cookie', 'session',
  'credential', 'bearer', 'apikey', 'privatekey', 'signature'];
const LEET_I = { '@': 'a', 4: 'a', 3: 'e', 1: 'i', 0: 'o', 5: 's', $: 's', 7: 't' };
const LEET_L = { ...LEET_I, 1: 'l' };

function leetHint(token) {
  if (!LEET_TOKEN_RE.test(token)) return false;
  for (const run of token.match(LEET_RUN_RE) ?? []) {
    if (!/[\d@$]/.test(run) || (run.match(/[A-Za-z]/g) ?? []).length < 2) continue;
    const low = run.toLowerCase();
    for (const map of [LEET_I, LEET_L]) {
      const folded = low.replace(/[\d@$]/g, (c) => map[c] ?? c);
      if (LEET_WORDS.some((w) => folded.includes(w))) return true;
    }
  }
  return false;
}

// Answers for tokens with a disguise, remembered: words of non-English text repeat on most lines.
const HIDES_CACHE = new Map();
const FORM_CACHE = new Map();
const HIDES_CACHE_MAX = 50000;

// The folded form of a token with a disguise, else null.
function disguisedForm(token) {
  if (!DISGUISE_RE.test(token)) return null;
  let f = FORM_CACHE.get(token);
  if (f === undefined) {
    f = foldDisguise(token);
    if (FORM_CACHE.size >= HIDES_CACHE_MAX) FORM_CACHE.clear();
    FORM_CACHE.set(token, f);
  }
  return f;
}

// True when one token (no spaces) hides a secret word behind a disguise.
function hidesHint(token) {
  if (!DISGUISE_RE.test(token)) return leetHint(token);
  let hit = HIDES_CACHE.get(token);
  if (hit === undefined) {
    const folded = foldDisguise(token);
    hit = false;
    for (const run of folded.match(RUN_RE) ?? []) if (isHint(run)) hit = true;
    if (!hit) hit = leetHint(folded);
    if (HIDES_CACHE.size >= HIDES_CACHE_MAX) HIDES_CACHE.clear();
    HIDES_CACHE.set(token, hit);
  }
  return hit;
}

// Start of the first whitespace-separated token before `limit` that hides a secret word, else -1.
function disguisedHint(s, limit) {
  if (!DISGUISE_RE.test(s) && !LEET_TOKEN_RE.test(s)) return -1;
  const n = s.length;
  let i = 0;
  while (i < limit) {
    if (isWs(s.charCodeAt(i))) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && !isWs(s.charCodeAt(j))) j++;
    if (hidesHint(s.slice(i, j))) return i;
    i = j;
  }
  return -1;
}

function known(w) {
  if (NOT_WORDS.has(w)) return false;
  if (WORDS.has(w)) return true;
  if (w.length > 3 && w.endsWith('s') && WORDS.has(w.slice(0, -1))) return true;
  if (w.length > 4 && w.endsWith('es') && WORDS.has(w.slice(0, -2))) return true;
  if (w.length > 4 && w.endsWith('ed') && (WORDS.has(w.slice(0, -2)) || WORDS.has(w.slice(0, -1)))) return true;
  if (w.length > 5 && w.endsWith('ing') && (WORDS.has(w.slice(0, -3)) || WORDS.has(`${w.slice(0, -3)}e`))) return true;
  return false;
}

// One list word of 2+ letters in lower case, Capitalised or ALL CAPS (never a camelCase join), or a contraction or
// possessive of one. A single letter is never a word.
function allowedWord(w) {
  const q = w.indexOf("'");
  if (q >= 0) {
    if (/^[A-Za-z]+'[A-Za-z]+$/.test(w) && CONTRACTIONS.has(w.replace("'", '').toLowerCase())) return true;
    return q === w.length - 2 && (w[q + 1] === 's' || w[q + 1] === 'S') && allowedWord(w.slice(0, q));
  }
  if (w.length < 2 || !/^[A-Za-z]+$/.test(w)) return false;
  const low = w.toLowerCase();
  if (w !== low && w !== w.toUpperCase() && w.slice(1) !== low.slice(1)) return false;
  return known(low);
}

function isWs(c) {
  return c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 ||
    c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

function isLetter(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

// A double quote or backtick, or a single quote that is not between two letters (can't, user's), opens quoted text.
function quoteAt(s, i) {
  const c = s.charCodeAt(i);
  if (c === 34 || c === 96) return true;
  return c === 39 && !(isLetter(s.charCodeAt(i - 1)) && isLetter(s.charCodeAt(i + 1)));
}

// One token without spaces: its shown edge punctuation and the word inside, or <*>.
function plainToken(text) {
  let a = 0;
  let b = text.length;
  while (a < b && EDGE.has(text[a])) a++;
  while (b > a && EDGE.has(text[b - 1])) b--;
  let lead = '';
  for (let k = 0; k < a; k++) if (SHOWN.has(text[k])) lead += text[k];
  let trail = '';
  for (let k = b; k < text.length; k++) if (SHOWN.has(text[k])) trail += text[k];
  if (a === b) return { t: lead + trail, variable: false };
  const ok = allowedWord(text.slice(a, b));
  return { t: lead + (ok ? text.slice(a, b) : PH) + trail, variable: !ok };
}

// The value of a key runs to the next `name=` pair, a `;` or `|`, a closing bracket the value did not open, or the end.
// Returns { end, any }: any = some non-space text was dropped.
function dropValue(s, from) {
  const n = s.length;
  let p = from;
  let depth = 0;
  let any = false;
  while (p < n) {
    const c = s.charCodeAt(p);
    if (isWs(c)) {
      let q = p + 1;
      while (q < n && isWs(s.charCodeAt(q))) q++;
      KEY_EQ_AT_RE.lastIndex = q;
      if (q < n && KEY_EQ_AT_RE.test(s)) return { end: q, any };
      p = q;
      continue;
    }
    if (quoteAt(s, p)) {
      const e = s.indexOf(s[p], p + 1);
      p = e < 0 ? n : e + 1;
      any = true;
      continue;
    }
    if (c === 40 || c === 91 || c === 123) depth++;
    else if (c === 41 || c === 93 || c === 125) {
      if (depth === 0) return { end: p, any };
      depth--;
    } else if ((c === 59 || c === 124) && depth === 0) return { end: p, any };
    any = true;
    p++;
  }
  return { end: n, any };
}

// A logger or source name (`c.e.Svc :`, `123#0:`, `app.db:`) may only follow up to MAX_HEADER header tokens: a bracketed
// tag (`[main]`) or a token without letters (`1234`, `---`, `*1`).
const MAX_HEADER = 6;
const BRACKETED_RE = /^[[(].*[\])]$/;

function headerChunk(chunk) {
  return BRACKETED_RE.test(chunk) || !/[A-Za-z]/.test(chunk);
}

// A dotted name (`c.e.Svc`, `app.db`), a process number (`123`, `123#0`) or a dunder name (`__main__`). A word,
// snake_case or camelCase key (`customer:`, `user_name:`) is a real key, also after a bracketed tag (`[main] user:`).
const SOURCE_RE = /^(?:[\p{L}\p{N}_$-]+(?:\.[\p{L}\p{N}_$-]+)+|\d+(?:#\d+)?|__[\p{L}\p{N}_]+__)$/u;

// After a bracketed tag (and one level word) a name is also a logger name when it is an error word, a Java file and
// line (Main.java:42), a PascalCase name of 2+ parts whose last part is a class suffix (OrderService, Main$OrderHandler)
// or one of SINGLE_CLASS (Scheduler); and no part of it is an identity, secret, abbreviation or key-tail word.
const CLASS_RE = /^[A-Z][A-Za-z0-9]*(?:\$[A-Za-z0-9]+)*$/;
const CLASS_SUFFIX = new Set(['service', 'controller', 'handler', 'manager', 'scheduler', 'worker', 'client', 'server', 'job', 'task',
  'listener', 'repository', 'exception', 'error', 'gateway', 'provider', 'factory', 'processor', 'adapter', 'filter', 'dao', 'impl',
  'helper', 'module', 'component', 'endpoint', 'consumer', 'producer', 'publisher', 'subscriber', 'executor', 'engine', 'application',
  'context']);
// a bare suffix word is most likely a key (`Service: x`, `Job: x`); these agent nouns alone are logger names
const SINGLE_CLASS = new Set(['scheduler', 'controller', 'handler', 'listener', 'worker']);
const JAVA_LINE_RE = /^([A-Z][A-Za-z0-9$]*)\.java:\d+$/;
const ERROR_WORDS = new Set(['error', 'exception', 'warning', 'warn', 'fatal', 'failure']);
const LEVEL_WORD_RE = /^(?:fatal|panic|critical|crit|severe|error|err|warn|warning|emerg|alert|info|notice|debug|trace)$/i;
const IDENTITY_WORDS = new Set(['user', 'username', 'userid', 'customer', 'clientid', 'account', 'acct', 'login', 'email',
  'mail', 'name', 'owner', 'tenant', 'host', 'hostname', 'ip', 'addr', 'address', 'password', 'pass', 'pwd', 'secret', 'token',
  'key', 'apikey', 'auth', 'session', 'cookie', 'card', 'ssn', 'phone']);
// as one part of a name: abbreviations, id/number tails and key tails (CreatedBy, RunAs, AccountNo, UserHandle)
const IDENTITY_PART = new Set(['cust', 'usr', 'uid', 'id', 'ids', 'number', 'num', 'by', 'to', 'as', 'no', 'nr', 'ref', 'code',
  'handle', 'holder', 'principal', 'contact', 'admin']);
const NAME_PART_RE = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;

function identityWord(w) {
  return IDENTITY_WORDS.has(w) || (w.length > 3 && w.endsWith('s') && IDENTITY_WORDS.has(w.slice(0, -1))) || isHint(w);
}

// The folded parts of a class name (`$`-separated segments, then capitalised parts), or null when one is an identity part.
function classParts(name) {
  const whole = foldDisguise(name).replace(/[^\p{L}\p{N}]/gu, '');
  if (whole === 'client' || identityWord(whole)) return null;
  const parts = (name.match(NAME_PART_RE) ?? []).map((p) => foldDisguise(p));
  for (const p of parts) if (identityWord(p) || IDENTITY_PART.has(p)) return null;
  return parts;
}

function taggedLogger(core) {
  if (core === '' || identityWord(foldDisguise(core))) return false;
  if (ERROR_WORDS.has(core.toLowerCase())) return true;
  const java = JAVA_LINE_RE.exec(core);
  if (java) return classParts(java[1]) !== null;
  if (!CLASS_RE.test(core)) return false;
  const parts = classParts(core);
  if (parts === null || parts.length === 0) return false;
  const last = parts[parts.length - 1];
  return parts.length === 1 ? SINGLE_CLASS.has(last) : CLASS_SUFFIX.has(last);
}

function edgeCore(name) {
  let a = 0;
  let b = name.length;
  while (a < b && EDGE.has(name[a])) a++;
  while (b > a && EDGE.has(name[b - 1])) b--;
  return name.slice(a, b);
}

function sourceName(name, tagged) {
  const core = edgeCore(name);
  return SOURCE_RE.test(core) || (tagged && taggedLogger(core));
}

// Fullwidth, small and ratio colons and equals signs are key separators like `:` and `=` (one UTF-16 unit each).
const WIDE_SEP_RE = /[：﹕∶꞉＝﹦]/;
const WIDE_SEP_G = new RegExp(WIDE_SEP_RE.source, 'g');
const WIDE_EQ = new Set(['＝', '﹦']);

// A path with a file name before a sentence colon (`C:\a\SKILL.md:`, `/etc/app.conf:`) is a location, not a key whose value is dropped.
const PATH_CHUNK_RE = /^(?:[A-Za-z]:)?[^\s=]*[\\/][^\s=\\/]*\.[A-Za-z0-9]{1,8}:$/;

// A whole folder or file name inside a path token (`\sessions\`, `/token.json`) is not a key: the path token becomes <*> and the words after it stay.
function isPathSegment(s, from, to) {
  const before = s[from - 1];
  const after = s[to];
  if (before !== '/' && before !== '\\') return false;
  if (after !== undefined && after !== '/' && after !== '\\' && after !== '.' && !isWs(s.charCodeAt(to))) return false;
  return true;
}

// Returns { text, cut, variable }: cut = a secret-like key ended the template, variable = some token was replaced.
function templateOf(input) {
  let s = String(input ?? '');
  if (s.length > MAX_INPUT) s = s.slice(0, MAX_INPUT);
  if (WIDE_SEP_RE.test(s)) s = s.replace(WIDE_SEP_G, (c) => (WIDE_EQ.has(c) ? '=' : ':'));
  let cut = -1;
  let hintRun = null;
  if (HINT_ANY_RE.test(s.toLowerCase())) {
    RUN_RE.lastIndex = 0;
    for (let m; (m = RUN_RE.exec(s)) !== null;) {
      if (isHint(m[0]) && !isPathSegment(s, m.index, m.index + m[0].length)) {
        cut = m.index;
        hintRun = m[0];
        break;
      }
    }
  }
  const hidden = disguisedHint(s, cut < 0 ? s.length : cut);
  if (hidden >= 0) {
    cut = hidden;
    hintRun = '';
  }
  // A hint inside a joined token (`table-token`, `dbPassword1`): the part before the hint becomes one <*>.
  let joined = false;
  if (cut > 0) {
    let b = cut;
    while (b > 0 && !isWs(s.charCodeAt(b - 1))) b--;
    if (/[A-Za-z0-9]/.test(s.slice(b, cut))) {
      joined = true;
      cut = b;
    }
  }
  const head = cut >= 0 ? s.slice(0, cut) : s;
  const n = head.length;
  const toks = [];
  let variable = false;
  let sp = false;
  const push = (t, space) => {
    if (t === '') return;
    const last = toks[toks.length - 1];
    if (t === PH && last && last.t === PH) return;
    toks.push({ t, sp: space });
  };
  const drop = (from) => {
    const d = dropValue(head, from);
    if (d.any) {
      push(PH, from < n && isWs(head.charCodeAt(from)));
      variable = true;
    }
    return d.end;
  };
  // Header state for the logger/source prefix: hdr = only header tokens so far, cand = the last token can be the name
  // before a lone ` : `.
  let hdr = true;
  let hdrN = 0;
  let bracket = false;
  let level = false;
  let cand = false;
  let i = 0;
  while (i < n) {
    if (isWs(head.charCodeAt(i))) {
      sp = true;
      i++;
      continue;
    }
    if (quoteAt(head, i)) {
      const e = head.indexOf(head[i], i + 1);
      i = e < 0 ? n : e + 1;
      push(PH, sp);
      variable = true;
      sp = false;
      hdr = false;
      cand = false;
      continue;
    }
    let j = i;
    while (j < n && !isWs(head.charCodeAt(j)) && !quoteAt(head, j)) j++;
    const chunk = head.slice(i, j);
    const eq = chunk.indexOf('=');
    let prefix = false;
    let b = chunk.length;
    if (eq < 0 && chunk.endsWith(':')) {
      while (b > 0 && chunk[b - 1] === ':') b--;
      prefix = b === 0 ? cand : hdr && hdrN < MAX_HEADER && sourceName(chunk.slice(0, b), bracket);
    }
    // a logger or source name and its separator: the message after it is templated word by word
    if (prefix) {
      const k = b > 0 ? plainToken(chunk.slice(0, b)) : { t: '', variable: false };
      if (k.variable) variable = true;
      push(`${k.t}:`, sp);
      i = j;
      hdr = false;
      cand = false;
    } else if (eq >= 0) {
      if (eq > 0) {
        const k = plainToken(chunk.slice(0, eq));
        if (k.variable) variable = true;
        push(`${k.t}=`, sp);
      } else push('=', sp);
      let v = i + eq + 1;
      while (v < j && (head[v] === '=' || head[v] === '>')) v++;
      i = drop(v);
      hdr = false;
      cand = false;
    } else if (chunk.endsWith(':') && PATH_CHUNK_RE.test(chunk)) {
      push(PH, sp);
      variable = true;
      i = j;
      hdr = false;
      cand = false;
    } else if (chunk.endsWith(':')) {
      const k = b > 0 ? plainToken(chunk.slice(0, b)) : { t: '', variable: false };
      if (k.variable) variable = true;
      push(`${k.t}:`, sp);
      i = drop(j);
      hdr = false;
      cand = false;
    } else {
      const k = plainToken(chunk);
      if (k.variable) variable = true;
      push(k.t, sp);
      i = j;
      cand = hdr && hdrN < MAX_HEADER && sourceName(chunk, bracket);
      if (hdr && headerChunk(chunk)) {
        hdrN++;
        if (BRACKETED_RE.test(chunk)) bracket = true;
      } else if (hdr && bracket && !level && LEVEL_WORD_RE.test(chunk)) {
        hdrN++;
        level = true;
      } else hdr = false;
    }
    // a dropped value can end right before the next key, after the spaces between them
    sp = i > 0 && i < n && isWs(head.charCodeAt(i - 1));
  }
  if (cut >= 0) {
    const last = toks[toks.length - 1];
    const space = cut > 0 && (isWs(s.charCodeAt(cut - 1)) || '_-$'.includes(s[cut - 1]) || (last !== undefined && last.t === PH));
    if (joined) push(PH, space);
    push(allowedWord(hintRun) ? hintRun : PH, joined || space);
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

const MARK = '\u0001';
const TEMPLATE_CHARS_RE = /[^A-Za-z'\u0001.=:,;()[\]{}!?#*+|&~^-]/;
const WORD_RUN_RE = /[A-Za-z']+/g;
const JOINED_RE = /[A-Za-z][^A-Za-z']+[A-Za-z]/;
// what may follow a key (`name:`, `name=`, `=`, `:`): its dropped value, the next key, or the end of its field
const AFTER_KEY_RE = /^(?:<\*>|[;|)\]}]|[A-Za-z]+(?:=|:$))/;

// True when `s` follows the template grammar: every word is one allowed word, no two words (or a word and a value)
// are joined inside one token, and a key is followed by its dropped value. Run on every string before output.
function validTemplate(s) {
  if (typeof s !== 'string' || s.length > 4 * MAX_INPUT) return false;
  const toks = s.split(' ');
  let seg = 0;
  for (let k = 0; k < toks.length; k++) {
    const tok = toks[k];
    if (tok === '') continue;
    const rest = tok.split(PH).join(MARK).split(CUT).join(MARK);
    if (TEMPLATE_CHARS_RE.test(rest) || JOINED_RE.test(rest)) return false;
    for (const w of rest.match(WORD_RUN_RE) ?? []) {
      const word = w.replace(/^'+|'+$/g, '');
      if (word !== '' && !allowedWord(word)) return false;
    }
    const eq = tok.indexOf('=');
    if (eq >= 0 && eq < tok.length - 1 && !tok.startsWith(PH, eq + 1)) return false;
    const isKey = tok.endsWith('=') || (tok.endsWith(':') && tok !== '::' && !(tok === 'by:' && toks[k - 1] === 'caused'));
    if (isKey && k + 1 < toks.length && !AFTER_KEY_RE.test(toks[k + 1]) && toks[k + 2] !== CUT &&
      !(tok.endsWith(':') && sourceKeyAt(toks, seg, k))) return false;
    // the exception and root-cause parts start after ` :: ` and ` | caused by: `
    if (tok === '::' || (tok === 'by:' && toks[k - 1] === 'caused')) seg = k + 1;
  }
  return true;
}

// The key at k is a logger or source name (`<*>:`, `<*> :`; a list word only as a tagged logger name, `[main] error:`):
// at most MAX_HEADER header tokens (a bracketed tag, no letters, or one level word after a tag) precede it in its part.
function sourceKeyAt(toks, seg, k) {
  let key = k;
  let name = toks[k].replace(/:+$/, '');
  if (name === '') {
    key = k - 1;
    if (key < seg) return false;
    name = toks[key];
  }
  if (key - seg > MAX_HEADER) return false;
  let bracket = false;
  let level = false;
  for (let q = seg; q < key; q++) {
    const h = toks[q];
    if (h.endsWith(':') || h.includes('=')) return false;
    if (BRACKETED_RE.test(h)) bracket = true;
    else if (bracket && !level && LEVEL_WORD_RE.test(h)) level = true;
    else if (/[A-Za-z]/.test(h.split(PH).join(''))) return false;
  }
  return name.includes(PH) || (bracket && taggedLogger(edgeCore(name)));
}

export { templateOf, validTemplate, isHint, hidesHint, disguisedForm, allowedWord, PH, CUT };
