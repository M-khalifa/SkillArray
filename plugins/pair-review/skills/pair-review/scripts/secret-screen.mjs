// Preflight secret screen: scans every file of an inputs folder for credential patterns before any paid call.
// It reports rule, file and line, never the matched text, and never redacts or edits a file.
import { promises as fs } from 'node:fs';
import path from 'node:path';

export class SecretScreenError extends Error {}

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const NAME = '(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth(?:orization)?|credential)s?';
const PLACEHOLDER = /^(?:<[^>]*>|\$\{[^}]*\}|\$\([^)]*\)|\{\{[^}]*\}\}|%[^%]*%|\*{3,}|x{3,}|\.{3,}|\[?redacted\]?|changeme|none|null|true|false|example|your[-_ ]?\w*|\$\w+|\d+|<.*)$/i;

// Each rule: id, regex over one line, and an optional check on the match that can clear it (a placeholder value).
const RULES = [
  { id: 'private-key', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { id: 'aws-access-key-id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { id: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'api-key-token', re: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{24,}\b/ },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { id: 'url-with-credentials', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:([^\s/@'"]+)@[^\s/'"]+/i, value: 1 },
  { id: 'connection-string-secret', re: /\b(?:password|pwd)\s*=\s*([^;\s'"]+)\s*;/i, value: 1 },
  { id: 'bearer-token', re: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/, value: 1 },
  { id: 'secret-assignment', re: new RegExp(`\\b[A-Za-z0-9_.-]*${NAME}[A-Za-z0-9_.-]*["']?\\s*(?::|=|=>)\\s*["']?([^\\s"',;]{6,})`, 'i'), value: 1 },
];

// Global copies, so every match on a line is checked, not just the first.
for (const rule of RULES) rule.all = new RegExp(rule.re.source, `${rule.re.flags}g`);

// A quoted code expression: a call (no word character right after a closing paren) or arrow, or a member path rooted at a constant or a well-known config object.
const CODE_ROOT = '(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|process|env|args|options|opts|config|cfg|this|self|os|ctx|req|request|settings|params)';
const CODE_VALUE = new RegExp(`^${CODE_ROOT}(?:\\.[A-Za-z_$][\\w$]*)+$`);
const CALL_VALUE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\(/;
const isCodeExpression = (value) => /=>/.test(value) || (CALL_VALUE.test(value) && !/\)[\w$]/.test(value)) || CODE_VALUE.test(value);

const isPlaceholder = (value) => PLACEHOLDER.test(String(value).trim());

// Field names that count tokens of a model call (input_tokens, cache_read_input_tokens, maxTokens) are not credentials.
const COUNT_NAME = /(?:input|output|prompt|completion|total|max|cache[_-]?read|cache[_-]?creation|cached|reasoning|fresh)[_.-]?tokens/gi;

// Hits in one text: { rule, line }. The matched text is never part of a hit.
export function screenText(text) {
  const hits = [];
  String(text).split(/\r?\n/).forEach((line, i) => {
    for (const rule of RULES) {
      const subject = rule.id === 'secret-assignment' ? line.replace(COUNT_NAME, 'N') : line;
      const real = (m) => rule.value === undefined
        || !(isPlaceholder(m[rule.value]) || (rule.id === 'secret-assignment' && isCodeExpression(m[rule.value])));
      if (![...subject.matchAll(rule.all)].some(real)) continue;
      hits.push({ rule: rule.id, line: i + 1 });
      break;
    }
  });
  return hits;
}

const KEY_BEGIN = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const lastAt = (line, re) => [...line.matchAll(re)].at(-1)?.index ?? -1;

// The text with every flagged line replaced by mark(rule); a private key is replaced through its END line, or to the end of the text.
export function redactText(text, mark = (rule) => `<redacted: ${rule}>`) {
  const hits = new Map(screenText(text).map((h) => [h.line, h.rule]));
  if (hits.size === 0) return text;
  let inKey = false;
  return String(text).split(/\r?\n/).map((line, i) => {
    const rule = inKey ? 'private-key' : hits.get(i + 1);
    if (rule === undefined) return line;
    if (rule === 'private-key') {
      const begin = lastAt(line, KEY_BEGIN);
      const end = lastAt(line, KEY_END);
      inKey = begin > end || (inKey && end === -1);
    }
    return mark(rule);
  }).join('\n');
}

// A sentence naming the first hit (rule and line, never the matched text) in a text that is about to be sent; null when it is clean.
export function screenProblem(text, label) {
  const hits = screenText(text);
  return hits.length === 0 ? null : `the secret screen stopped ${label}: ${hits[0].rule} at line ${hits[0].line}${hits.length > 1 ? ` (and ${hits.length - 1} more)` : ''}; replace the credential with a placeholder, then start again`;
}

async function* walk(dir) {
  for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield { full, entry };
  }
}

// swap16 needs an even length and edits in place, hence the trimmed copy.
const utf16be = (buf) => Buffer.from(buf.subarray(0, buf.length - (buf.length % 2))).swap16().toString('utf16le');

// File bytes as text: a BOM or the NUL byte parity of UTF-16 picks the encoding, anything else is read as latin1.
function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) return utf16be(buf.subarray(2));
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  const pairs = Math.min(buf.length, 4096) >> 1;
  const nuls = [0, 0];
  for (let i = 0; i < pairs * 2; i += 1) if (buf[i] === 0) nuls[i % 2] += 1;
  const [even, odd] = nuls;
  if (pairs > 0 && odd >= pairs * 0.3 && even < pairs * 0.05) return buf.toString('utf16le');
  if (pairs > 0 && even >= pairs * 0.3 && odd < pairs * 0.05) return utf16be(buf);
  return buf.toString('latin1');
}

// Both hit lists in line order, one hit per line, the first list winning.
function mergeHits(hits, more) {
  const seen = new Set(hits.map((h) => h.line));
  return [...hits, ...more.filter((h) => !seen.has(h.line))].sort((a, b) => a.line - b.line);
}

// Hits in a file's text; binary or latin1 text with NULs is screened again with them removed.
function screenDecoded(text) {
  const hits = screenText(text);
  return text.includes('\0') ? mergeHits(hits, screenText(text.replaceAll('\0', ''))) : hits;
}

// Scans every file under dir. Returns { files, hits: [{ file, line, rule }], skipped: [{ file, why }] }; a file too large to scan is a skip the caller must treat as a stop.
export async function screenFolder(dir) {
  const root = path.resolve(dir);
  const stat = await fs.stat(root).catch(() => null);
  if (stat === null || !stat.isDirectory()) throw new SecretScreenError(`${root} is not a folder`);
  const out = { files: 0, hits: [], skipped: [] };
  for await (const { full, entry } of walk(root)) {
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (!entry.isFile()) {
      out.skipped.push({ file: rel, why: 'not a regular file (a link or other entry is not scanned and not staged)' });
      continue;
    }
    const size = (await fs.stat(full)).size;
    if (size > MAX_FILE_BYTES) {
      out.skipped.push({ file: rel, why: `larger than ${MAX_FILE_BYTES} bytes: not scanned` });
      continue;
    }
    out.files += 1;
    const buf = await fs.readFile(full);
    const text = decode(buf);
    const raw = buf.toString('latin1');
    let hits = screenDecoded(text);
    // A BOM file may hold appended single-byte text (cmd >> after PowerShell >), so a clean one is screened as raw bytes too.
    if (text !== raw && hits.length === 0) hits = screenText(raw.replaceAll('\0', ''));
    for (const h of hits) out.hits.push({ file: rel, ...h });
  }
  return out;
}

// One line per hit, "file:line rule", then the instruction; empty when the folder is clean.
export function formatScreen(result) {
  const lines = [
    ...result.hits.map((h) => `${h.file}:${h.line} ${h.rule}`),
    ...result.skipped.map((s) => `${s.file} ${s.why}`),
  ];
  if (lines.length === 0) return '';
  return `${lines.join('\n')}\nreplace each file with a sanitized copy (no automatic redaction), then start again`;
}

export const screenClean = (result) => result.hits.length === 0 && result.skipped.length === 0;
