// Frozen acceptance set for round 5 (review of cdb3128). `mod` is a digest module, so the same cases
// run unchanged against cdb3128 and the current code. Sentinel for secrets: QZQ.
import { digestWith } from '../round4/harness.mjs';

export { digestWith };
const everything = ({ d, md }) => `${JSON.stringify(d)}\n${md}`;

// ---------- (a) must-mask: H2, M3, M4 ----------

let t = Date.UTC(2026, 2, 1, 10, 0, 0);
const ts = () => new Date((t += 5000)).toISOString();
const pem = (sen) => `-----BEGIN PRIVATE KEY-----\\n${sen}${'A'.repeat(1700)}\\n-----END PRIVATE KEY-----\\n`;

// where: 'record' = the line must give a signature; 'any' = it may be an unparsed line
export const MUST_MASK = [];
const text = (id, f) => MUST_MASK.push({ id, where: 'record', text: `${ts()} ERROR tag${id.replace(/\W/g, '')} ${f(`QZQ${MUST_MASK.length}x`)}` });
const json = (id, f) => MUST_MASK.push({ id, where: 'any', text: JSON.stringify({ ts: ts(), level: 'error', msg: `tag${id.replace(/\W/g, '')} probe`, ...f(`QZQ${MUST_MASK.length}x`) }) });
const raw = (id, where, f) => MUST_MASK.push({ id, where, text: f(`QZQ${MUST_MASK.length}x`) });

// reviewer m2.log: keys and forms that leaked on cdb3128
[['pass=', (s) => `pass=${s}`], ['DB_PASS=', (s) => `DB_PASS=${s}`], ['pw=', (s) => `pw=${s}`], ['session=', (s) => `session=${s}`], ['sess=', (s) => `sess=${s}`],
  ['connect.sid', (s) => `connect.sid=s%3A${s}.sig`], ['rack.session', (s) => `rack.session=${s}`], ['ASP.NET_SessionId', (s) => `ASP.NET_SessionId=${s}`],
  ['laravel_session', (s) => `laravel_session=${s}`], ['password_confirmation', (s) => `password_confirmation=${s}`], ['passwordConfirm', (s) => `passwordConfirm=${s}`],
  ['secret_key_base', (s) => `secret_key_base: ${s}`], ['password_hash', (s) => `password_hash=${s}`], ['XML', (s) => `<password>${s}</password>`],
  ['urlenc', (s) => `body=user%3Dbob%26password%3D${s}`], ['urlenc-start', (s) => `password%3D${s}`], ['french', (s) => `mot de passe=${s}`], ['russian', (s) => `пароль=${s}`],
  ['space-sep', (s) => `PASSWORD ${s}`], ['env-space-sep', (s) => `ENV REDIS_PASSWORD ${s}`],
  ['digest-auth', (s) => `Authorization: Digest username="bob", response="${s}"`], ['aws4', (s) => `Authorization: AWS4-HMAC-SHA256 Credential=AKIAX/x, Signature=${s}`],
  ['session_id-ids', (s) => `session_id=${s}`], ['sessionId-ids', (s) => `sessionId=${s}`], ['unterminated-quote', (s) => `password="${s} and more`],
  ['long-quoted-straddle-2000', (s) => `private_key="${pem(s)}" done`], ['quoted-over-500', (s) => `${'x'.repeat(480)} password="${s}"`],
  ['msg-cap-straddle', (s) => `${'m '.repeat(980)}password="${s}${'v'.repeat(60)}"`],
  ['password=', (s) => `password=${s}`], ['Cookie', (s) => `Cookie: a=b; session=${s}`], ['Set-Cookie attrs', (s) => `Set-Cookie: id=${s}; Path=/; Secure; HttpOnly; SameSite=Lax`],
  ['Bearer', (s) => `Authorization: Bearer ${s}`], ['url creds', (s) => `https://u:${s}@h.example.com/`], ['env', (s) => `export AWS_SECRET_ACCESS_KEY=${s}`],
].forEach(([id, f]) => text(id, f));
// reviewer m2j.log: JSON keys
[['json password_hash', (s) => ({ password_hash: s })], ['json secretValue', (s) => ({ secretValue: s })], ['json api_key_id', (s) => ({ api_key_id: s })],
  ['json DB_PASS', (s) => ({ env: { DB_PASS: s } })], ['json session', (s) => ({ cookies: { session: s } })], ['json session_id', (s) => ({ session_id: s })],
  ['json gcp private_key', (s) => ({ creds: { type: 'service_account', private_key: pem(s).replace(/\\n/g, '\n') } })],
  ['json 32k straddle', (s) => ({ pad: 'p'.repeat(32700), password: `${s}${'z'.repeat(200)}` })],
  ['json 32k straddle early', (s) => ({ password: `${s}${'z'.repeat(33000)}` })],
  ['json nested arr', (s) => ({ a: [{ b: [{ token: s }] }] })], ['json escaped', (s) => ({ body: `{"password":"${s}"}` })],
].forEach(([id, f]) => json(id, f));
// reviewer unparsed.log: secrets on lines with no time and no level (unparsed_samples)
raw('unparsed session=', 'any', (s) => `session=${s}`);
raw('unparsed banner password=', 'any', (s) => `random banner password=${s}`);
raw('unparsed Authorization', 'any', (s) => `Authorization: Bearer ${s}`);
raw('unparsed Cookie', 'any', (s) => `GET /x Cookie: ${s}`);
raw('unparsed indented sid', 'any', (s) => `  sid=${s}abcdefgh`);
// M3: the 200-character cut of unparsed samples and the 2000-character line cut must not open a quoted value
raw('unparsed quote cut at 200', 'any', (s) => `${'x'.repeat(185)} password="${s}${'y'.repeat(60)}"`);
raw('unparsed unterminated', 'any', (s) => `banner password="${s} and more`);
raw('record line cut at 2000', 'record', (s) => `${ts()} ERROR cut ${'w '.repeat(990)}password="${s}${'q'.repeat(100)}"`);
// M4: a secret on the line after its key
raw('continuation password=', 'record', (s) => `${ts()} ERROR login failed password=\n    ${s}`);
raw('continuation Bearer', 'record', (s) => `${ts()} ERROR call failed Authorization: Bearer\n\t${s}`);
raw('continuation unparsed', 'any', (s) => `db config password:\n  ${s}`);

export async function runMask(mod, c) {
  const r = await digestWith(mod, { 'm.log': `${c.text}\n` });
  const hay = everything(r);
  if (c.where === 'record' && r.d.signatures.length === 0) return 'no signature produced';
  if (r.d.signatures.length === 0 && !r.d.logs.some((l) => l.unparsed_lines + l.records > 0) && !r.d.privacy.suppressed.secret_value_lines) return 'nothing read';
  const at = hay.indexOf('QZQ');
  return at >= 0 ? `leaked: ...${hay.slice(Math.max(0, at - 40), at + 20)}` : null;
}

// ---------- (b) H1: session ids are never listed ----------

export function sessionIdLog() {
  const L = [];
  const base = Date.UTC(2026, 2, 1, 10, 0, 0);
  for (let m = 0; m < 120; m++) L.push(`${new Date(base + m * 60000).toISOString()} INFO heartbeat`);
  for (let i = 0; i < 6; i++) {
    const at = new Date(base + (90 + i) * 60000 + 30000).toISOString();
    L.push(`${at} ERROR login failed request_id=req-000${i} session_id=QZQsessA${i} sessionId=QZQsessB${i} user_id=user-00${i}`);
  }
  L.sort();
  return `${L.join('\n')}\n`;
}

export async function runSessionIds(mod) {
  const r = await digestWith(mod, { 's.log': sessionIdLog() });
  const sig = r.d.signatures.find((s) => s.message.includes('login failed'));
  if (!sig) return 'no signature';
  const a = sig.affected_ids;
  if (!a || typeof a.total !== 'number') return `no id count: ${JSON.stringify(a)}`;
  const bad = [];
  if ('ids' in a) bad.push('id values listed');
  if (a.total !== 12) bad.push(`want 12 distinct ids counted (6 request_id + 6 user_id; session ids excluded), got ${a.total}`);
  if (everything(r).includes('QZQ')) bad.push('session id value in the output');
  if (everything(r).includes('req-000')) bad.push('request id value in the output');
  return bad.length ? bad.join('; ') : null;
}

// ---------- (c) M1: must-not-mask (reviewer nm.mjs, all 57) ----------

export const NM = [
  'token: refreshed', 'token: revoked', 'token: issued for client portal', 'Token: validated', 'credentials: loaded from vault', 'secret: loaded from vault',
  'password: successfully changed', 'password: OK', 'api_key: present', 'session_id: none', 'Token: validating signature',
  'Running basic sanity checks', 'basic health check failed', 'Basic settings loaded', 'Bearer tokens expired', 'basic latency probe timed out',
  'require_password=false', 'use_token=true', 'password_min_length=8', 'max_tokens=4096', 'token_count=5', 'tokenizer: bert',
  'secret rotation completed', 'password policy updated', 'cookie banner shown', 'Cookie: none', 'cookies: 3 rejected', 'cookies: blocked by browser',
  'sid=ORCL', 'oracle sid: ORCLPROD1', 'session: started', 'session: expired for user', 'Session: closed by peer',
  'Authorization: denied for role admin', 'authorization: pending approval', 'Authorization failed: missing scope',
  'password: changed by admin', 'token: rotated by scheduler', 'access_key: rotated', 'private_key: generated', 'credentials: refreshed from IMDS',
  'secret: Kubernetes secret mounted', 'password: reset link sent', 'token: refresh succeeded', 'token: refresh failed',
  'passphrase: prompt skipped', 'Basic auth realm configured', 'bearer-only client registered', 'Bearer realm="api"',
  'mot de passe incorrect', 'Fehler: Passwort falsch', 'Ошибка: неверный пароль',
  'token: QueueFull', 'token: ConnectionReset', 'secret: NotFound', 'password: TooShort',
];
// Cases where privacy wins: a capitalised word after "secret:" can be a password, so it stays masked.
export const NM_MASKED_BY_DESIGN = {
  'secret: Kubernetes secret mounted': 'a single capitalised word after a secret key is treated as the value (criterion 1 wins)',
};

// Templates cut at the first secret-like word, so "kept" now means: the phrase is still one valid, non-empty template.
export function runKeep(mod, c) {
  const t = mod.templateOf(c).text;
  if (!mod.validTemplate(t)) return `invalid template: ${t}`;
  // the allowlist is English: a non-English phrase that starts with its secret word keeps no readable word
  if (c === 'mot de passe incorrect') return t === '<*> <redacted>' ? null : `unexpected template: ${t}`;
  if (!t.split('<*>').join('').split('<redacted>').join('').trim()) return `empty template: ${t}`;
  return null;
}

// overmask.log: ten different errors stay ten signatures, the realm line stays as written
export const OVERMASK_LOG = [
  '2026-03-01T10:00:01Z ERROR token: refreshed', '2026-03-01T10:00:02Z ERROR token: revoked', '2026-03-01T10:00:03Z ERROR token: QueueFull',
  '2026-03-01T10:00:04Z ERROR basic health check failed', '2026-03-01T10:00:05Z ERROR basic sanity check failed', '2026-03-01T10:00:06Z ERROR credentials: loaded from vault',
  '2026-03-01T10:00:07Z ERROR credentials: missing from vault', '2026-03-01T10:00:08Z WARN WWW-Authenticate: Basic realm="api"', '2026-03-01T10:00:09Z ERROR secret: NotFound',
  '2026-03-01T10:00:10Z ERROR secret: Forbidden',
].join('\n') + '\n';

export async function runOvermaskLog(mod) {
  const r = await digestWith(mod, { 'o.log': OVERMASK_LOG });
  const bad = [];
  if (r.d.totals.records !== 10) bad.push(`${r.d.totals.records} records, want 10`);
  const msgs = r.d.signatures.map((s) => s.message);
  for (const want of ['basic health check failed', 'basic sanity check failed']) if (!msgs.includes(want)) bad.push(`lost "${want}": ${msgs.join(' / ')}`);
  return bad.length ? bad.join('; ') : null;
}

// ---------- (d) H4, M5, L1: records kept, times read where cheap, never double counted ----------

// first: ISO time, or 'untimed'; invalid: the line counts in the invalid-date warning
export const RECORD_SHAPES = [
  { id: 'bad-day', line: '2026-02-30T10:00:24Z ERROR badday failed', word: 'badday failed', first: 'untimed', invalid: true },
  { id: 'bad-month', line: '2026-13-45 10:00:24 ERROR badmonth failed', word: 'badmonth failed', first: 'untimed', invalid: true },
  { id: 'tomcat', line: '01-Mar-2026 10:00:27.123 SEVERE [main] org.apache.catalina.startup tomcat failed', word: 'tomcat failed', first: '2026-03-01T10:00:27.123Z' },
  { id: 'dd-mm-yyyy', line: '01-03-2026 10:00:27 ERROR ddmm failed', word: 'ddmm failed', first: '2026-03-01T10:00:27.000Z' },
  { id: 'dd.mm.yyyy', line: '01.03.2026 10:00:27 ERROR dotdate failed', word: 'dotdate failed', first: '2026-03-01T10:00:27.000Z' },
  { id: 'yyyymmdd', line: '20260301 10:00:28 ERROR compact failed', word: 'compact failed', first: '2026-03-01T10:00:28.000Z' },
  { id: 'us-date', line: '3/1/2026 10:00:12 AM ERROR usdate failed', word: 'usdate failed', first: '2026-03-01T10:00:12.000Z' },
  { id: 'us-date-pm', line: '3/1/2026 1:05:12 PM ERROR usdate pm failed', word: 'usdate pm failed', first: '2026-03-01T13:05:12.000Z' },
  { id: 'rfc1123', line: 'Sun, 01 Mar 2026 10:00:23 GMT ERROR rfcdate failed', word: 'rfcdate failed', first: '2026-03-01T10:00:23.000Z' },
  { id: 'win-csv', line: 'Error,3/1/2026 10:00:12 AM,Application Error,1000,None,wincsv failed', word: 'wincsv failed', first: '2026-03-01T10:00:12.000Z' },
  { id: 'win-evt', line: '2026-03-01 10:00:12 Level=Error Source=App EventID=1000 winevt failed', word: 'winevt failed', first: '2026-03-01T10:00:12.000Z' },
  { id: 'ruby-error', line: 'E, [2026-03-01T10:00:19.123456 #123] ERROR -- : rails failed', word: 'rails failed', first: '2026-03-01T10:00:19.123Z' },
  { id: 'ruby-warn', line: 'W, [2026-03-01T10:00:20.123456 #123]  WARN -- : rails warn', word: 'rails warn', first: '2026-03-01T10:00:20.123Z', level: 'WARN' },
  { id: 'serilog-err', line: '2026-03-01 10:00:11.123 +00:00 [ERR] serilog failed', word: 'serilog failed', first: '2026-03-01T10:00:11.123Z' },
  { id: 'serilog-wrn', line: '2026-03-01 10:00:12.123 +00:00 [WRN] serilog warn', word: 'serilog warn', first: '2026-03-01T10:00:12.123Z', level: 'WARN' },
  { id: 'serilog-ftl', line: '2026-03-01 10:00:13.123 +00:00 [FTL] serilog fatal', word: 'serilog fatal', first: '2026-03-01T10:00:13.123Z', level: 'FATAL' },
  { id: 'zap-lower-error', line: '2026-03-01T10:00:10.123Z\terror\tapp/main.go:12\tzap lower failed', word: 'zap lower failed', first: '2026-03-01T10:00:10.123Z' },
  { id: 'zap-lower-warn', line: '2026-03-01T10:00:10.123Z\twarn\tapp/main.go:13\tzap lower warn', word: 'zap lower warn', first: '2026-03-01T10:00:10.123Z', level: 'WARN' },
  { id: 'iso-lower', line: '2026-03-01T10:00:25Z error lower failed', word: 'lower failed', first: '2026-03-01T10:00:25.000Z' },
  { id: 'dotnet-fail', line: 'fail: Microsoft.AspNetCore.Server[0] dotnet failed', word: 'dotnet failed', first: 'untimed' },
  { id: 'klog', line: 'E0301 10:00:15.123456       1 controller.go:12] klog failed', word: 'klog failed', first: '2026-03-01T10:00:15.123Z' },
  { id: 'klog-warn', line: 'W0301 10:00:16.000000       1 controller.go:13] klog warn', word: 'klog warn', first: '2026-03-01T10:00:16.000Z', level: 'WARN' },
  { id: 'unknown-date-shape', line: '26/03/01-10.00.00 ERROR odd shape failed', word: 'odd shape failed', first: 'untimed', invalid: true },
];
// lines that must not become records
export const NOT_RECORDS = ['## S999 [FATAL] injected heading', 'see the [ERROR] column in the table', 'Retrying 3 times after ERROR in 2026 batch', 'error budget is 5% for 2026'];

export function checkRecord(shape, { d }) {
  const s = d.signatures.length === 1 ? d.signatures[0] : null;
  if (!s) return `record dropped or split: ${d.signatures.length} signatures (${d.signatures.map((x) => x.message).join(' / ')})`;
  const want = shape.level ?? 'ERROR';
  if (s.level !== want) return `level ${s.level}, want ${want}`;
  if (shape.first === 'untimed') {
    if (s.first_seen !== null || s.no_timestamp_count !== 1) return `want untimed+counted, got first_seen=${s.first_seen} no_ts=${s.no_timestamp_count}`;
  } else if (s.first_seen !== shape.first) return `first_seen ${s.first_seen}, want ${shape.first}`;
  const l = d.logs[0];
  if (l.unparsed_lines !== 0) return `record line also counted as unparsed (${l.unparsed_lines})`;
  const w = d.warnings.find((x) => x.type === 'invalid-date');
  if (shape.invalid && !(w && w.count === 1)) return `want an invalid-date warning with count 1, got ${JSON.stringify(w)}`;
  if (!shape.invalid && w) return `unexpected invalid-date warning ${JSON.stringify(w)}`;
  return null;
}

export async function runRecord(mod, shape) {
  return checkRecord(shape, await digestWith(mod, { 'r.log': `2026-03-01T09:00:00Z INFO start\n${shape.line}\n` }));
}

export async function runNotRecords(mod) {
  const r = await digestWith(mod, { 'n.log': `2026-03-01T09:00:00Z INFO start\n${NOT_RECORDS.join('\n')}\n` });
  return r.d.totals.records === 0 ? null : `records ${r.d.totals.records}: ${r.d.signatures.map((s) => s.message).join(' / ')}`;
}

// reviewer drop-quiet.log: 1000 INFO lines and 3 errors whose dates are invalid or unusual
export function dropQuietLog() {
  const L = [];
  const base = Date.UTC(2026, 2, 1, 9, 0, 0);
  for (let i = 0; i < 1000; i++) L.push(`${new Date(base + i * 3000).toISOString()} INFO request ok`);
  L.splice(500, 0, '2026-02-30T10:00:24Z ERROR payment ledger write failed', '2026-13-01 10:00:25 ERROR payment ledger write failed',
    '01-Mar-2026 10:00:27.123 SEVERE [main] org.apache.catalina.core.StandardContext.startInternal Context failed');
  return `${L.join('\n')}\n`;
}

export async function runDropQuiet(mod) {
  const { d } = await digestWith(mod, { 'q.log': dropQuietLog() });
  const bad = [];
  if (d.totals.records !== 3) bad.push(`records ${d.totals.records}, want 3`);
  const w = d.warnings.find((x) => x.type === 'invalid-date');
  if (!w || w.count !== 2) bad.push(`invalid-date ${JSON.stringify(w)}, want count 2`);
  if (d.logs[0].no_timestamp_records !== 2) bad.push(`no_timestamp_records ${d.logs[0].no_timestamp_records}, want 2`);
  if (d.logs[0].unparsed_lines !== 0) bad.push(`unparsed ${d.logs[0].unparsed_lines}, want 0`);
  return bad.length ? bad.join('; ') : null;
}

// L1: a time-only record and an untimed-level record are records, not unparsed lines
export async function runNoDoubleCount(mod) {
  const text = ['2026-03-01T09:00:00Z INFO start', '10:00:08.123 [main] ERROR com.acme.X - timeonly failed', 'ERROR plain untimed failure', '[WARN] bracketed untimed warning'].join('\n');
  const { d } = await digestWith(mod, { 't.log': `${text}\n` });
  const l = d.logs[0];
  const bad = [];
  if (d.totals.records !== 3) bad.push(`records ${d.totals.records}, want 3`);
  if (l.unparsed_lines !== 0) bad.push(`unparsed ${l.unparsed_lines}, want 0`);
  if (l.parsed_lines !== 4) bad.push(`parsed ${l.parsed_lines}, want 4`);
  return bad.length ? bad.join('; ') : null;
}

// a JSON error line over 32k characters is cut while reading; it is still an error record
export async function runLongJson(mod) {
  const line = JSON.stringify({ ts: '2026-03-01T10:00:00Z', level: 'error', msg: 'huge payload rejected', body: 'b'.repeat(40000) });
  const { d } = await digestWith(mod, { 'j.log': `${line}\n` });
  const s = d.signatures.find((x) => x.message.includes('huge payload rejected'));
  return s && s.level === 'ERROR' ? null : `dropped: ${d.signatures.map((x) => x.message).join(' / ')} records=${d.totals.records}`;
}

// ---------- (e) H3, M2: bursts (the reviewer's genburst.mjs, genburst2.mjs and genburst3.mjs, same seed) ----------

const T0 = Date.UTC(2026, 2, 1, 0, 0, 0);
const M = 60000;
const iso = (ms) => new Date(ms).toISOString();

export function burstLogs() {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const logs = {};
  const save = (name, recs) => {
    recs.sort((a, b) => a[0] - b[0]);
    logs[name] = `${recs.map(([tt, l]) => `${iso(tt)} ${l}`).join('\n')}\n`;
  };
  const info = (from, to, every) => { const r = []; for (let x = from; x < to; x += every) r.push([x, 'INFO heartbeat ok']); return r; };
  const errs = (from, n, spreadMs, msg = 'ERROR job step failed: timeout') => { const r = []; for (let i = 0; i < n; i++) r.push([from + Math.floor((i * spreadMs) / n), msg]); return r; };
  { const r = info(T0, T0 + 1440 * M, M); for (let x = T0; x < T0 + 1440 * M; x += 5 * M) r.push(...errs(x + 1000, 3, 5000)); save('cron5', r); }
  { const r = []; for (let d = 0; d < 7; d++) r.push(...errs(T0 + d * 1440 * M + 120 * M, 600, 30 * M)); save('nightly-only', r); }
  { const r = info(T0, T0 + 7 * 1440 * M, 5 * M); for (let d = 0; d < 7; d++) r.push(...errs(T0 + d * 1440 * M + 120 * M, 600, 30 * M)); save('nightly-info', r); }
  { const r = info(T0, T0 + 1440 * M, M); for (let h = 0; h < 24; h++) r.push(...errs(T0 + h * 60 * M + 10 * M, 50, 5 * M)); save('hourly', r); }
  { const r = info(T0, T0 + 1440 * M, 2 * M); for (let k = 0; k < 6; k++) r.push(...errs(T0 + k * 240 * M + 30 * M, 40 + Math.floor(rnd() * 80), 20 * M)); save('etl4h', r); }
  { const r = info(T0, T0 + 1440 * M, M); for (let x = T0; x < T0 + 1440 * M; x += 10 * M) r.push([x + 3000, 'ERROR job step failed: timeout']); r.push(...errs(T0 + 700 * M, 500, 10 * M)); save('incident24h', r); }
  { const r = info(T0, T0 + 10 * M, 10000); r.push(...errs(T0, 200, 10 * M)); save('shortjob10m', r); }
  { const r = info(T0, T0 + 25 * M, 10000); r.push(...errs(T0 + 10 * M, 100, 5 * M)); save('shortjob25m-phase', r); }
  { const r = errs(T0, 600, 60 * M); r.push([T0 + 1440 * M, 'INFO stray']); save('steady-stray', r); }
  { const r = []; for (let i = 0; i < 30; i++) r.push([T0 + Math.floor(rnd() * 1440 * M), 'ERROR job step failed: timeout']); save('sparse-only', r); }
  { const r = []; for (let i = 0; i < 30; i++) r.push([T0 + Math.floor(rnd() * 1440 * M), 'ERROR job step failed: timeout']); r.push(...errs(T0 + 800 * M, 60, 3 * M)); save('sparse-spike', r); }
  { const r = []; for (let h = 0; h < 24; h += 3) r.push([T0 + h * 60 * M, 'ERROR job step failed: timeout']); r.push(...errs(T0 + 700 * M, 100, 10 * M)); save('sparse3h-spike10m', r); }
  { const r = info(T0, T0 + 1440 * M, M); for (let h = 0; h < 24; h++) r.push(...errs(T0 + h * 60 * M + 10 * M, 50, 5 * M)); r.push(...errs(T0 + 810 * M, 400, 4 * M)); save('hourly-bigspike', r); }
  { const r = info(T0, T0 + 1440 * M, M); for (let h = 0; h < 24; h++) r.push(...errs(T0 + h * 60 * M + 10 * M, 50, 5 * M)); r.push(...errs(T0 + 810 * M, 125, 4 * M)); save('hourly-2.5xspike', r); }
  { const r = info(T0, T0 + 45 * M, 10000); r.push(...errs(T0, 45, 45 * M)); r.push(...errs(T0 + 30 * M, 120, 2 * M)); save('incident45m', r); }
  { const r = info(T0, T0 + 20 * M, 10000); r.push(...errs(T0, 20, 20 * M)); r.push(...errs(T0 + 15 * M, 120, 2 * M)); save('incident20m', r); }
  { const r = info(T0, T0 + 5 * 1440 * M, 5 * M); [10, 25, 45, 15, 60].forEach((d, i) => r.push(...errs(T0 + i * 1440 * M + 120 * M, d * 20, d * M))); save('nightly-irregular', r); }
  { const r = info(T0, T0 + 720 * M, M); for (let k = 0; k < 3; k++) r.push(...errs(T0 + 200 * M + k * 120 * M, 150, 3 * M)); save('3incidents', r); }
  { const r = info(T0, T0 + 600 * M, M); r.push(...errs(T0, 200, 3 * M)); for (let x = T0 + 10 * M; x < T0 + 600 * M; x += 15 * M) r.push([x, 'ERROR job step failed: timeout']); save('incident-at-start', r); }
  { const r = info(T0, T0 + 1440 * M, M); for (let x = T0; x < T0 + 1440 * M; x += 20 * M) r.push([x + 5000, 'ERROR job step failed: timeout']); r.push(...errs(T0 + 300 * M, 200, 5 * M)); r.push(...errs(T0 + 1000 * M, 200, 5 * M)); save('2incidents', r); }
  { const r = info(T0, T0 + 1440 * M, M); for (let x = T0; x < T0 + 1440 * M; x += 15 * M) r.push(...errs(x, 4, 60000)); save('cron15', r); }
  { const r = info(T0, T0 + 1440 * M, M); for (let h = 0; h < 24; h++) if (h !== 9) r.push(...errs(T0 + h * 60 * M + 10 * M, 50, 5 * M)); save('hourly-skip1', r); }
  { const r = info(T0, T0 + 1440 * M, M); for (let h = 0; h < 24; h++) r.push(...errs(T0 + h * 60 * M + 10 * M, h === 9 ? 150 : 50, (h === 9 ? 15 : 5) * M)); save('hourly-onelong', r); }
  { const r = info(T0, T0 + 1440 * M, M); for (let h = 0; h < 24; h++) r.push(...errs(T0 + h * 60 * M + 10 * M, 50, 5 * M)); r.push(...errs(T0 + 812 * M, 8, 2 * M)); save('hourly-smallextra', r); }
  { const r = info(T0, T0 + 1440 * M, M); for (let h = 0; h < 24; h++) r.push(...errs(T0 + h * 60 * M + 10 * M + (h % 3) * 4 * M, 50, 5 * M)); save('hourly-jitter4m', r); }
  { const r = info(T0, T0 + 2 * 1440 * M, 5 * M); for (let d = 0; d < 2; d++) r.push(...errs(T0 + d * 1440 * M + 120 * M, 600, 30 * M)); save('nightly-2nights-info', r); }
  { const r = []; for (let d = 0; d < 2; d++) r.push(...errs(T0 + d * 1440 * M + 120 * M, 600, 30 * M)); save('nightly-2nights-only', r); }
  return logs;
}

// windows: the HH:MM start of each genuine burst (reviewer windows.json); none listed = no burst may be reported.
// warn: a warning type that must be present. hitOptional: the window may also be left out.
export const BURST_EXPECT = {
  'cron5': {}, 'nightly-only': {}, 'nightly-info': {}, 'hourly': {}, 'etl4h': {}, 'shortjob10m': {}, 'shortjob25m-phase': {}, 'steady-stray': {},
  'sparse-only': {}, 'cron15': {}, 'hourly-skip1': {}, 'hourly-onelong': {}, 'hourly-smallextra': {}, 'hourly-jitter4m': {}, 'nightly-irregular': {},
  'nightly-2nights-info': { warn: 'periodic-activity' }, 'nightly-2nights-only': {},
  'incident24h': { windows: ['11:40'] }, 'sparse-spike': { windows: ['13:20'] }, 'sparse3h-spike10m': { windows: ['11:40'] },
  'hourly-bigspike': { windows: ['13:30'] }, 'hourly-2.5xspike': { windows: ['13:30'], hitOptional: true },
  'incident45m': { windows: ['00:30'] }, '3incidents': { windows: ['03:20', '05:20', '07:20'] }, 'incident-at-start': { windows: ['00:00'] },
  '2incidents': { windows: ['05:00', '16:40'] },
  // 20 minutes of log: under the 30 minutes of quiet time a burst needs (round 4 rule, short-log-flood); a warning instead
  'incident20m': { warn: 'insufficient-baseline' },
};

export function checkBurstCase(name, d) {
  const e = BURST_EXPECT[name];
  const want = e.windows ?? [];
  const got = d.bursts.map((b) => b.start.slice(11, 16));
  const extra = got.filter((x) => !want.includes(x));
  const missed = want.filter((x) => !got.includes(x));
  const bad = [];
  if (extra.length) bad.push(`${extra.length} false burst(s) ${extra.slice(0, 5).join(',')}`);
  if (missed.length && !e.hitOptional) bad.push(`missed ${missed.join(',')}`);
  if (e.warn && !d.warnings.some((w) => w.type === e.warn)) bad.push(`no ${e.warn} warning (${d.warnings.map((w) => w.type).join(',')})`);
  return bad.length ? bad.join('; ') : null;
}

export async function runBurstCase(mod, name, logText) {
  const { d } = await digestWith(mod, { [`${name}.log`]: logText });
  return checkBurstCase(name, d);
}
