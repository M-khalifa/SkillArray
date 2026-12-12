// Frozen acceptance set for round 4. `mod` is a digest module (the repo's, or an archived older one),
// so the same cases run unchanged against R2, R3 and the current code.
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function digestWith(mod, files, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-r4-'));
  try {
    const paths = [];
    for (const [name, content] of Object.entries(files)) {
      const p = path.join(dir, name);
      await fs.writeFile(p, content);
      paths.push(p);
    }
    const d = mod.finalizeDigest(await mod.scanLogs(paths, { year: 2026, ...options }));
    return { d, md: mod.renderMarkdown(d) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const everything = ({ d, md }) => `${JSON.stringify(d)}\n${md}`;

// ---------- (a) must-mask ----------

const S = (n) => `SENTINEL-${n}-SECRET`;
const b64 = (s) => Buffer.from(s).toString('base64');
const PFX = '2026-03-01T10:00:00Z ERROR ';
const jline = (obj) => JSON.stringify({ level: 'error', message: 'call failed', ...obj });

export const MUST_MASK = [];
let n = 0;
function must(id, text, secrets) {
  MUST_MASK.push({ id, text, secrets });
}
const plain = (id, tpl, extra = []) => {
  n += 1;
  MUST_MASK.push({ id, text: `${PFX}${tpl.replaceAll('@S', S(n))}`, secrets: [S(n), ...extra] });
};

// reviewer leaks (round 3, F1/F12)
must('rv-password-colon', `${PFX}login failed password: hunter2`, ['hunter2']);
must('rv-yaml-dump', `${PFX}yaml dump:  password: Sup3rS3cret!`, ['Sup3rS3cret!']);
must('rv-cookie-plain', `${PFX}cookie: a8F3kd02LmQ`, ['a8F3kd02LmQ']);
must('rv-sid', `${PFX}lookup failed sid=abcdef0123456789`, ['abcdef0123456789']);
must('rv-bearer-10lower', `${PFX}auth failed Bearer abcdefghij`, ['abcdefghij']);
must('rv-bearer-mixedcase', `${PFX}auth failed BeArEr abcdefghijklmnop`, ['abcdefghijklmnop']);
must('rv-json-password', `{"level":"error","message":"login failed","password":"hunter2"}`, ['hunter2']);
must('rv-pgpassword', `${PFX}psql failed PGPASSWORD=hunter2 psql -h x`, ['hunter2']);
must('rv-x-api-key', `${PFX}upstream rejected X-Api-Key: abc123def456`, ['abc123def456']);
must('rv-fat-arrow', `${PFX}config dump password => s3cr3tvalue`, ['s3cr3tvalue']);
must('rv-multihost-uri', `${PFX}connect failed mongodb://u:p@h1.example.com,h2.example.com/db`, ['h1.example.com', 'h2.example.com']);
must('rv-single-label-host', `${PFX}connect failed postgres://u:pw1@intranet/db`, ['intranet']);

// separator and quoting forms
plain('pw-eq', 'login failed password=@S');
plain('pw-colon', 'login failed password: @S');
plain('pw-colon-nospace', 'login failed password:@S');
plain('pw-spaced-colon', 'login failed Password : @S');
plain('pw-upper', 'login failed PASSWORD=@S');
plain('pw-fat-arrow', 'login failed password => @S');
plain('pw-dq', 'login failed password="@S"');
plain('pw-dq-spaces', 'login failed password: "pre @S post"');
plain('pw-sq', "login failed password: '@S'");
plain('pw-passwd', 'login failed passwd=@S');
plain('pw-passphrase', 'login failed Passphrase: @S');
plain('pw-python-dict', "login failed {'password': '@S', 'user': 'bob'}");
plain('pw-comma-follow', 'login failed user=bob, password=@S, retry=3');
plain('secret-eq', 'init failed secret=@S');
plain('client-secret-eq', 'init failed client_secret=@S');
plain('client-secret-dash', 'init failed client-secret: @S');
plain('token-eq', 'call failed token=@S');
plain('access-token', 'call failed access_token=@S');
plain('refresh-token', 'call failed refresh_token: @S');
plain('token-capital', 'call failed Token: @S');
plain('api-key-eq', 'call failed api_key=@S');
plain('apikey-colon', 'call failed apikey: @S');
plain('api-dash-key', 'call failed API-KEY=@S');
plain('x-api-key-hdr', 'call failed X-Api-Key: @S');
plain('x-api-key-lower', 'call failed x-api-key=@S');
plain('env-db-password', 'start failed DB_PASSWORD=@S');
plain('env-pgpassword', 'start failed PGPASSWORD=@S');
plain('env-github-token', 'start failed GITHUB_TOKEN=@S');
plain('env-aws-secret', 'start failed AWS_SECRET_ACCESS_KEY=@S');
plain('env-mysql-pwd', 'start failed MYSQL_PWD=@S');
plain('env-export', 'start failed export API_TOKEN=@S');
plain('yaml-dump', 'yaml dump:  password: @S');
plain('url-query-token', 'redirect failed https://x.example.com/cb?access_token=@S&state=1');
plain('http-query-password', 'GET /login?password=@S&user=bob failed');
plain('authz-bearer', 'rejected Authorization: Bearer @S');
plain('authz-bearer-lower', 'rejected authorization: bearer @S');
plain('bearer-mixed', 'rejected BeArEr @S');
plain('authz-token-scheme', 'rejected Authorization: Token @S');
n += 1;
must('authz-basic-realistic', `${PFX}rejected Authorization: Basic ${b64(`svc:${S(n)}`)}`, [b64(`svc:${S(n)}`)]);
must('authz-bearer-hex40', `${PFX}rejected Bearer 3f9a1c0b7d2e4a5f8b6c9d0e1f2a3b4c5d6e7f80`, ['3f9a1c0b7d2e4a5f8b6c9d0e1f2a3b4c5d6e7f80']);
must('jwt', `${PFX}rejected token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`, ['SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c']);
// cookies and sessions
plain('cookie-list', 'rejected Cookie: session=@S; theme=dark');
plain('set-cookie', 'rejected Set-Cookie: sid=@S; Path=/; HttpOnly');
plain('set-cookie-lower', 'rejected set-cookie: JSESSIONID=@S; Secure');
plain('cookie-bare', 'rejected cookie: @S');
plain('cookie-eq-bare', 'rejected cookie=@S');
plain('sessionid', 'rejected sessionid=@S');
plain('session-id-colon', 'rejected session_id: @S');
plain('sid-eq', 'rejected sid=@S');
plain('phpsessid', 'rejected PHPSESSID=@S');
// JSON, flat and nested, one object per line
for (const key of ['password', 'passwd', 'secret', 'token', 'api_key', 'apikey', 'access_token', 'client_secret']) {
  n += 1;
  must(`json-flat-${key}`, jline({ [key]: S(n) }), [S(n)]);
  n += 1;
  must(`json-nested-${key}`, jline({ ctx: { auth: { [key]: S(n) } } }), [S(n)]);
}
n += 1;
must('json-spaced', `{"level": "error", "message": "x", "password": "${S(n)}"}`, [S(n)]);
n += 1;
must('json-in-message', JSON.stringify({ level: 'error', message: `payload {"password":"${S(n)}"}` }), [S(n)]);
n += 1;
must('json-numeric-password', `{"level":"error","message":"x","password": 482916735}`, ['482916735']);
n += 1;
must('jsonl-two-lines', `${jline({ password: S(n) })}\n${jline({ token: S(n + 1) })}`, [S(n), S(n + 1)]);
n += 1;
n += 1;
// URL credentials
plain('url-pg', 'connect failed postgres://app:@S@db01.corp.example.com:5432/app', ['db01']);
n += 1;
must('url-multihost', `${PFX}connect failed mongodb://u:${S(n)}@h1.example.com,h2.example.com:27017/db?replicaSet=r`, [S(n), 'h1.example.com', 'h2.example.com']);
n += 1;
must('url-single-label', `${PFX}connect failed amqp://guest:${S(n)}@rabbit:5672/`, [S(n), 'rabbit']);
n += 1;
must('url-empty-user', `${PFX}connect failed redis://:${S(n)}@cache.example.com:6379/0`, [S(n), 'cache.example.com']);
n += 1;
must('url-at-in-password', `${PFX}connect failed mysql://root:pa@${S(n)}@db.example.com/x`, [S(n), 'db.example.com']);
n += 1;
must('url-pct-password', `${PFX}connect failed https://user:p%40ss-${S(n)}@host.example.com/x`, [S(n), 'host.example.com']);

// reviewer probe list m1 (round 3): each value must not survive
const M1 = [
  ['Authorization: Bearer abcdefghijklmnop', 'abcdefghijklmnop'],
  ['Authorization: Bearer abcdefghij', 'abcdefghij'],
  ['Authorization: Bearer AbCdEfGhIj', 'AbCdEfGhIj'],
  ['Authorization: bearer eyJhbGciOiJIUzI1NiJ9', 'eyJhbGciOiJIUzI1NiJ9'],
  ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
  ['Authorization: Basic YWRtaW46YWRtaW4=', 'YWRtaW46YWRtaW4='],
  ['Authorization: BeArEr Zx9kLmQpRtYw', 'Zx9kLmQpRtYw'],
  ['Authorization: Bearer sk_live_abcdefgh', 'sk_live_abcdefgh'],
  ['Authorization: Bearer abcdefgh_ijklmnopq', 'abcdefgh_ijklmnopq'],
  ['Authorization: Bearer ABCDEFGHIJKLMNOP', 'ABCDEFGHIJKLMNOP'],
  ['password: hunter2', 'hunter2'],
  ['password:hunter2', 'hunter2'],
  ['password = hunter2', 'hunter2'],
  ['Password: "hunter 2"', 'hunter 2'],
  ['pwd=s3cret', 's3cret'],
  ['pwd: s3cret', 's3cret'],
  ['Cookie: session=abc123; theme=dark', 'abc123'],
  ['cookie: abc123', 'abc123'],
  ['Set-Cookie: JSESSIONID=ABCD1234; Path=/', 'ABCD1234'],
  ['sid=S-1-5-21-12345', 'S-1-5-21-12345'],
  ['sid=abcdef0123456789', 'abcdef0123456789'],
  ['session_id=a8f9c0d1', 'a8f9c0d1'],
  ['passwd=Tr0ub4dor&3', 'Tr0ub4dor'],
  ['db_password=hunter2', 'hunter2'],
  ['DB_PASSWORD=hunter2', 'hunter2'],
  ['PGPASSWORD=hunter2', 'hunter2'],
  ['password\t=\thunter2', 'hunter2'],
  ['"password":"hunter2"', 'hunter2'],
  ["{'password': 'hunter2'}", 'hunter2'],
  ['password => hunter2', 'hunter2'],
  ['X-Api-Key: abcdef0123456789abcdef', 'abcdef0123456789abcdef'],
];
M1.forEach(([t, v], i) => must(`m1-${i + 1}`, `${PFX}${t}`, [v]));

// plain-word values: a rule keyed on the value's shape (digits, case, length) would leak these
const PLAIN = [
  ['password: opensesame', 'opensesame'], ['passwd: letmein', 'letmein'], ['secret=swordfish', 'swordfish'],
  ['cookie: abcdefghijk', 'abcdefghijk'], ['sid=abcdefgh', 'abcdefgh'], ['Token: abcdefgh', 'abcdefgh'],
  ['api_key: abcdefghijkl', 'abcdefghijkl'], ['Bearer abcdefghij', 'abcdefghij'], ['bearer abcdefghijklm', 'abcdefghijklm'],
  ['BEARER abcdefghij', 'abcdefghij'], ['Authorization: Basic abcdefghij', 'abcdefghij'], ['x-api-key: abcdefghij', 'abcdefghij'],
  ['{"password":"opensesame"}', 'opensesame'],
  ['password: opensesame for admin', 'opensesame'], ['Bearer abcdefghij for user', 'abcdefghij'],
  ['secret: swordfish and more', 'swordfish'], ['passwd: letmein please retry', 'letmein'], ['Bearer abcdefghijklm was rejected', 'abcdefghijklm'],
  ['Token: abcdefgh sent to server', 'abcdefgh'], ['password => opensesame', 'opensesame'],
];
PLAIN.forEach(([t, v], i) => must(`plainword-${i + 1}`, t.startsWith('{') ? `{"level":"error","message":"x",${t.slice(1)}` : `${PFX}${t}`, [v]));

// host-named files: the host part must go (reviewer probe list m4)
const HOSTFILES = [
  ['loading db01.corp.example.com.conf', 'db01.corp.example.com'], ['read web-02.prod.example.io.yaml failed', 'web-02'],
  ['cfg node7.dc1.example.net.cfg', 'node7'], ['x mail.example.co.uk.ini', 'example.co.uk'],
  ['open server.example.com.pem', 'server.example.com'], ['open db01.corp.example.com.key', 'db01.corp.example.com'],
];
HOSTFILES.forEach(([t, v], i) => must(`hostfile-${i + 1}`, `${PFX}${t}`, [v]));

// ---------- (b) must-not-mask ----------

export const MUST_KEEP = [
  'Basic authentication failed',
  'Bearer authentication required',
  'Basic validation failed',
  'Bearer configuration required',
  'password policy updated',
  'password policy: minimum length 12',
  'password: must contain 8 characters',
  'password must be at least 8 characters',
  'password is required',
  'token expired',
  'cookies: 3 rejected',
  'Cookie: consent banner failed',
  'PWD=/srv/app',
  'PWD=C:\\work\\app',
  'SID=ORCL',
  'Oracle SID=ORCL listener down',
  'auth=basic authentication required for resource',
  'Basic authentication failed for user',
  'using Bearer authentication scheme',
  'password reset email sent',
  'password: is required',
  'invalid password: too short',
  'password changed; pwd=/home/app',
  'PWD=/var/lib/app',
  'pwd:C:\\Users\\x',
  'cookies: disabled in browser',
  'oracle sid=ORCL',
  'load foo.min.js.gz',
  'read app.module.ts.bak',
  'read messages.pt.br.json',
  'open jquery.ui.min.css',
  'cannot load settings.local.yaml',
  'read logback.spring.xml',
  'open docker-compose.override.yml',
  'read app.config.local.ini',
  'read com.example.app.properties',
  'load vendor.bundle.js.map',
  'read data.backup.2025.tar.gz',
];

// ---------- (c) timestamp shapes ----------
// expect: [keyword in message, first_seen ISO | 'untimed', sample[0] must contain]
export const TS_SHAPES = [
  { id: 'iso-offset-pipe', line: '2026-03-01T10:00:01.123+00:00 | ERROR | iso offset pipe failure', word: 'iso offset pipe failure', first: '2026-03-01T10:00:01.123Z' },
  { id: 'iso-z-pipe-warn', line: '2026-03-01T10:00:03Z | WARN | iso warn pipe', word: 'iso warn pipe', first: '2026-03-01T10:00:03.000Z', level: 'WARN' },
  { id: 'bracket-iso-pipe', line: '[2026-03-01T10:00:04Z] | ERROR | bracket pipe failure', word: 'bracket pipe failure', first: '2026-03-01T10:00:04.000Z' },
  { id: 'level-first-pipe', line: 'ERROR | 2026-03-01T10:00:03Z | level first pipe failure', word: 'level first pipe failure', first: '2026-03-01T10:00:03.000Z', orUntimed: true },
  { id: 'compose-v1', line: 'web_1    | 2026-03-01T10:00:00Z ERROR compose prefixed failure', word: 'compose prefixed failure', first: '2026-03-01T10:00:00.000Z', sample: 'web_1' },
  { id: 'compose-v2', line: 'web-1  | 2026-03-01T10:00:01Z ERROR compose v2 failure', word: 'compose v2 failure', first: '2026-03-01T10:00:01.000Z', sample: 'web-1' },
  { id: 'compose-pipe-cols', line: 'api_1 | 2026-03-01T10:00:05Z | ERROR | compose and pipe columns', word: 'compose and pipe columns', first: '2026-03-01T10:00:05.000Z', sample: 'api_1' },
  { id: 'tag-pid', line: 'app[123]: ERROR cache stampede', word: 'cache stampede', first: 'untimed', sample: 'app[123]:' },
  { id: 'tag-pid-ts', line: 'app[123]: 2026-03-01T10:00:05Z ERROR tag pid failure', word: 'tag pid failure', first: '2026-03-01T10:00:05.000Z', sample: 'app[123]:' },
  { id: 'loguru', line: '2026-03-01 10:00:00.123 | ERROR    | app.db:connect:42 - loguru failure', word: 'loguru failure', first: '2026-03-01T10:00:00.123Z' },
  { id: 'logback-pipe', line: '2026-03-01 10:00:04,123 | ERROR | logback pipe failure', word: 'logback pipe failure', first: '2026-03-01T10:00:04.123Z' },
  { id: 'logback-classic', line: '10:00:04.123 [main] ERROR com.acme.Svc - logback classic failure', word: 'logback classic failure', first: 'untimed' },
  { id: 'untimed-error', line: 'ERROR plain untimed failure', word: 'plain untimed failure', first: 'untimed' },
  { id: 'untimed-warn', line: 'WARN plain untimed warning', word: 'plain untimed warning', first: 'untimed', level: 'WARN' },
  { id: 'untimed-bracket', line: '[ERROR] bracketed untimed failure', word: 'bracketed untimed failure', first: 'untimed' },
];

export function checkShape(shape, { d }) {
  const s = d.signatures.find((x) => x.message.includes(shape.word) || x.sample.join('\n').includes(shape.word));
  if (!s) return `record dropped: no signature containing "${shape.word}" (signatures: ${d.signatures.map((x) => x.message).join(' / ')})`;
  const want = shape.level ?? 'ERROR';
  if (s.level !== want) return `level ${s.level}, want ${want}`;
  if (shape.first === 'untimed') {
    if (s.first_seen !== null || s.no_timestamp_count !== 1) return `want untimed+counted, got first_seen=${s.first_seen} no_ts=${s.no_timestamp_count}`;
  } else if (s.first_seen !== shape.first) {
    if (!(shape.orUntimed && s.first_seen === null && s.no_timestamp_count === 1)) return `first_seen ${s.first_seen}, want ${shape.first}`;
  }
  if (shape.sample && !s.sample[0].includes(shape.sample)) return `sample[0] lost "${shape.sample}": ${s.sample[0]}`;
  return null;
}

// ---------- (d) bursts ----------

const T0 = Date.UTC(2025, 2, 1, 8);
const stamp = (ms) => new Date(ms).toISOString();

// minutes of heartbeat INFO every minute; `per` errors in every `nth` minute; optional stray line.
export function genBurst({ mins, per, nth = 1, stray = 0, strayLevel = 'INFO', beat = true }) {
  const L = [];
  for (let m = 0; m < mins; m++) {
    if (beat) L.push(`${stamp(T0 + m * 60000)} INFO heartbeat`);
    if (m % nth === 0) for (let k = 0; k < per; k++) L.push(`${stamp(T0 + m * 60000 + 1000 + k * 100)} ERROR db timeout after ${k} ms`);
  }
  if (stray) L.push(`${stamp(T0 + stray * 60000)} ${strayLevel} stray line`);
  return `${L.join('\n')}\n`;
}

function nightly(days, minutes, per) {
  const L = [];
  for (let day = 0; day < days; day++) {
    const base = T0 + day * 86400000 - 6 * 3600000;
    for (let m = 0; m < minutes; m++) {
      L.push(`${stamp(base + m * 60000)} INFO batch step`);
      for (let k = 0; k < per; k++) L.push(`${stamp(base + m * 60000 + 1000 + k * 100)} ERROR row rejected`);
    }
  }
  return `${L.join('\n')}\n`;
}

// steady log with one genuine spike in the middle
function spike() {
  const L = [];
  for (let m = 0; m < 180; m++) {
    L.push(`${stamp(T0 + m * 60000)} ERROR steady failure`);
    L.push(`${stamp(T0 + m * 60000 + 500)} INFO heartbeat`);
  }
  for (let m = 90; m < 94; m++) for (let k = 0; k < 40; k++) L.push(`${stamp(T0 + m * 60000 + 2000 + k * 100)} ERROR queue full`);
  return `${L.sort().join('\n')}\n`;
}

// 30 minutes of ticks, the last 5 with a flood: only 25 observed quiet minutes
function shortFlood() {
  const L = [];
  for (let m = 0; m < 30; m++) {
    L.push(`${stamp(T0 + m * 60000)} INFO heartbeat`);
    if (m >= 25) for (let k = 0; k < 40; k++) L.push(`${stamp(T0 + m * 60000 + 1000 + k * 100)} ERROR flood failure`);
  }
  return `${L.join('\n')}\n`;
}

// one tick, then a day later 5 observed minutes with a flood in the last one: the day in between was not observed
function floodAfterStray() {
  const L = [`${stamp(T0)} INFO tick`];
  for (let m = 0; m < 5; m++) {
    L.push(`${stamp(T0 + 86400000 + m * 60000)} INFO heartbeat`);
    if (m === 4) for (let k = 0; k < 40; k++) L.push(`${stamp(T0 + 86400000 + m * 60000 + 1000 + k * 100)} ERROR flood failure`);
  }
  return `${L.join('\n')}\n`;
}

function hourly(hours, minutes, per) {
  const L = [];
  for (let m = 0; m < hours * 60; m++) {
    L.push(`${stamp(T0 + m * 60000)} INFO heartbeat`);
    if (m % 60 < minutes) for (let k = 0; k < per; k++) L.push(`${stamp(T0 + m * 60000 + 1000 + k * 100)} ERROR hourly sync failed`);
  }
  return `${L.join('\n')}\n`;
}

// hourly 3-minute job (8 errors/min) all day, plus one 80-error minute at minute 700
function hourlyPlusSpike() {
  const L = [];
  for (let m = 0; m < 1440; m++) {
    L.push(`${stamp(T0 + m * 60000)} INFO heartbeat`);
    const n = m === 700 ? 80 : m % 60 < 3 ? 8 : 0;
    for (let k = 0; k < n; k++) L.push(`${stamp(T0 + m * 60000 + 1000 + k * 50)} ERROR hourly sync failed`);
  }
  return `${L.join('\n')}\n`;
}

function continuous24h() {
  const L = [];
  for (let m = 0; m < 1440; m++) {
    L.push(`${stamp(T0 + m * 60000)} INFO heartbeat`);
    L.push(`${stamp(T0 + m * 60000 + 3000)} ERROR steady failure`);
  }
  return `${L.join('\n')}\n`;
}

function sparseStream() {
  const L = [];
  for (let m = 0; m < 1440; m += 37) L.push(`${stamp(T0 + m * 60000)} ERROR sparse failure`);
  return `${L.join('\n')}\n`;
}

// errors-only log: 3 errors every 2 hours for 7 days, plus one half-hour worker crash storm (the earlier B.log shape)
function errorsOnly() {
  const L = [];
  const t = Date.UTC(2025, 2, 1);
  for (let h = 0; h < 7 * 24; h += 2) for (let k = 0; k < 3; k++) L.push([t + h * 3600000 + k * 1000, 'ERROR upstream timed out']);
  for (let i = 0; i < 8; i++) L.push([t + 3 * 86400000 + 1800000 + i * 5000, 'ERROR worker crashed']);
  L.sort((a, b) => a[0] - b[0]);
  return `${L.map(([ts, m]) => `${stamp(ts)} ${m}`).join('\n')}\n`;
}

const fixture = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');

// expect: 'none' (no burst), 'burst' (exactly one), 'none+warn' (no burst and an insufficient-baseline warning)
export const BURST_CASES = [
  { id: '5min-job', text: () => genBurst({ mins: 5, per: 10 }), expect: 'none' },
  { id: '5min-job-stray-1d', text: () => genBurst({ mins: 5, per: 10, stray: 1440 }), expect: 'none' },
  { id: 'nightly-20min-7days', text: () => nightly(7, 20, 6), expect: 'none' },
  { id: 'period-30-stray-1d', text: () => genBurst({ mins: 30, per: 6, stray: 1440 }), expect: 'none' },
  { id: 'period-60-stray-1d', text: () => genBurst({ mins: 60, per: 6, stray: 1440 }), expect: 'none' },
  { id: 'period-30-stray-2h', text: () => genBurst({ mins: 30, per: 6, stray: 150 }), expect: 'none' },
  { id: 'period-60-stray-2h', text: () => genBurst({ mins: 60, per: 6, stray: 180 }), expect: 'none' },
  { id: 'period-60-stray-62min', text: () => genBurst({ mins: 60, per: 6, stray: 122 }), expect: 'none' },
  { id: 'period-120-stray-1d', text: () => genBurst({ mins: 120, per: 6, stray: 1440 }), expect: 'none' },
  { id: 'period-180-stray-1d', text: () => genBurst({ mins: 180, per: 10, stray: 1440 }), expect: 'none' },
  { id: 'period-300-every2-stray-1d', text: () => genBurst({ mins: 300, per: 6, nth: 2, stray: 1440 }), expect: 'none' },
  { id: 'continuous-24h', text: continuous24h, expect: 'none' },
  { id: 'sparse-stream', text: sparseStream, expect: 'none' },
  { id: 'repeated-hourly', text: () => hourly(24, 5, 6), expect: 'none' },
  { id: 'steady-3h', text: () => genBurst({ mins: 180, per: 10 }), expect: 'none' },
  { id: 'short-log-flood', text: shortFlood, expect: 'none+warn' },
  { id: 'flood-after-stray-1d', text: floodAfterStray, expect: 'none+warn' },
  { id: 'spike-in-steady', text: spike, expect: 'burst' },
  { id: 'hourly-job-plus-spike', text: hourlyPlusSpike, expect: 'burst+periodic' },
  { id: 'errors-only-B', text: errorsOnly, expect: 'burst' },
  { id: 'file-errors-only-B.log', text: () => fixture('errors-only-B.log'), expect: 'burst' },
  { id: 'file-errors-only-C.log', text: () => fixture('errors-only-C.log'), expect: 'burst' },
  { id: 'file-errors-hourly-A.log', text: () => fixture('errors-hourly-A.log'), expect: 'burst' },
  { id: 'file-nightly.log', text: () => fixture('nightly.log'), expect: 'none' },
  { id: 'file-outage.log', text: () => fixture('outage.log'), expect: 'none' },
];
// the reviewer's genburst.mjs parameter sets (mins_per_nth_stray)
for (const [mins, per, nth, stray] of [[120, 6, 1, 1440], [180, 10, 1, 1440], [300, 6, 2, 0], [300, 6, 2, 1440], [30, 6, 1, 1440], [60, 10, 1, 0], [60, 10, 1, 1440], [60, 2, 1, 1440], [60, 6, 1, 125], [60, 6, 1, 1440], [60, 6, 1, 180]]) {
  BURST_CASES.push({ id: `genburst-${mins}_${per}_${nth}_${stray}`, text: () => genBurst({ mins, per, nth, stray }), expect: 'none' });
}

export function checkBurst(c, { d }) {
  const warn = d.warnings.some((w) => w.type === 'insufficient-baseline');
  const got = `bursts=${d.bursts.length} warn=${warn}`;
  const periodic = d.warnings.some((w) => w.type === 'periodic-activity');
  if (c.expect === 'burst+periodic') {
    if (d.bursts.length !== 1 || !periodic) return `want 1 burst and a periodic-activity warning, ${got} periodic=${periodic}`;
    return d.bursts[0].start === stamp(T0 + 700 * 60000 + 1000) ? null : `burst is not the spike: ${d.bursts[0].start}`;
  }
  if (c.expect === 'burst') return d.bursts.length === 1 ? null : `want exactly 1 burst, ${got} ${JSON.stringify(d.bursts.map((b) => [b.start, b.end, b.records]))}`;
  if (d.bursts.length !== 0) return `want no burst, ${got} ${JSON.stringify(d.bursts.map((b) => [b.start, b.end, b.records]))}`;
  if (c.expect === 'none+warn' && !warn) return `want an insufficient-baseline warning, ${got}`;
  return null;
}

// ---------- (e) F4 / F12 / F13 / F14 ----------

export const HOST_WORD_LOG = [
  'Mar  1 10:00:00 web app[12]: ERROR web request failed in /srv/web/app.py for web-client',
  'Mar  1 10:00:01 app app[13]: ERROR app crashed: java.lang.Error at com.app.Main',
  'Mar  1 10:00:02 localhost kernel: ERROR localhost disk error on db',
  'Mar  1 10:00:03 db postgres[1]: ERROR db error: connection to db lost',
  'Mar  1 10:00:04 zeta sshd[2]: ERROR failed for zeta',
  'Mar  1 10:00:05 alpha sshd[2]: ERROR failed for alpha',
  'Mar  1 10:00:06 prod-db-07 sshd[2]: ERROR failed for prod-db-07',
  'Traceback (most recent call last):',
  '  File "/srv/web/app.py", line 3, in <module>',
  'ValueError: web',
].join('\n') + '\n';

// ---------- case runners ----------

export async function runMaskMust(mod, c) {
  const r = await digestWith(mod, { 'm.log': `${c.text}\n` });
  const hay = everything(r);
  const leaked = c.secrets.filter((s) => hay.includes(s));
  if (r.d.signatures.length === 0) return 'no signature produced (the line was not read as an error)';
  return leaked.length ? `leaked: ${leaked.join(' | ')}` : null;
}

export async function runMustKeep(mod, text) {
  const line = `${PFX}${text}`;
  const r = await digestWith(mod, { 'k.log': `${line}\n` });
  const sample = r.d.signatures[0]?.sample.join('\n') ?? '';
  if (!sample.includes(text)) return `changed in sample: ${sample}`;
  if (!r.d.signatures[0].message.replace(/<n>/g, '').length) return 'empty message';
  if (r.d.masking.total !== 0) return `masked ${r.d.masking.total} item(s) ${JSON.stringify(r.d.masking.counts)}: ${sample}`;
  return null;
}

export async function runShape(mod, shape) {
  const r = await digestWith(mod, { 's.log': `${shape.line}\n` });
  return checkShape(shape, r);
}

export async function runBurst(mod, c) {
  const r = await digestWith(mod, { 'b.log': c.text() }, { year: 2025 });
  return checkBurst(c, r);
}
