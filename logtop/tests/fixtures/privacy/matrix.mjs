// Privacy-gate matrix: synthetic secret values (unique prefix, middle and suffix markers per case) under many key
// spellings, separators, terminators and formats. Synthetic data only; no live credentials.

export const KEYS = [
  'password', 'Password', 'PASSWORD', 'passwd', 'pwd', 'pass', 'pw', 'password1', 'PASSWORD_2', 'dbPassword1', 'user.password[0]',
  'passWord', 'userpass', 'passphrase', 'secret', 'client_secret', 'SECRETKEY', 'privatekey', 'api_key', 'apiKey', 'API_KEY2',
  'X-Api-Key', 'token', 'access_token', 'accessToken2', 'TOKEN2', 'token_v2', 'refresh_token', 'auth', 'auth_key', 'authKey',
  'Authorization', 'session', 'sessionid', 'JSESSIONID', 'PHPSESSID', 'connect.sid', 'sid2', 'session_id', 'cookie', 'Set-Cookie',
  'credentials', 'creds', 'AccountKey', 'sig', 'signature', 'pass_phrase', 'SESSIONCOOKIE', 'Ocp-Apim-Subscription-Key',
  'пароль', 'contraseña', 'Passwort', 'mot de passe', 'パスワード', '密码',
];
export const SEPARATORS = ['=', ': ', ':', ' = ', '=>', ' ', '\t', ':='];
export const TERMINATORS = ['', ' next', ',next', ';next', '&next=1', ')', ']', '}', '"'];

let serial = 0;
// 'words' mode: the value parts are allowlisted words, so only the secret-key cut can keep them out of the output.
let mode = 'markers';
const LIST_WORDS = [['admin', 'storm', 'test'], ['ledger', 'basic', 'glitch'], ['data', 'kernel', 'cache']];
// One case: a value built from three markers joined by `joiner`; every marker is unique to the case.
export function makeCase(joiner = '') {
  serial += 1;
  const k = serial.toString(36).padStart(4, '0');
  const markers = mode === 'words' ? LIST_WORDS[serial % LIST_WORDS.length] : [`qzp${k}x`, `qzm${k}x`, `qzs${k}x`];
  return { id: k, markers, value: markers.join(joiner) };
}

const JOINERS = ['', '_', ',', ';', ')', ']', '}', '"', "'", ' ', '&', '%2C', '/'];
const ts = (i) => new Date(Date.UTC(2026, 2, 1, 10, 0, 0) + i * 1000).toISOString();

// Returns { name: { text, cases, records } } for every format; `records` is the expected error-record count.
export function buildMatrix(valueMode = 'markers') {
  mode = valueMode;
  const files = {};
  const add = (name, lines, cases, records = lines.length) => {
    files[name] = { text: `${lines.join('\n')}\n`, cases, records };
  };
  {
    const lines = [];
    const cases = [];
    let j = 0;
    for (const key of KEYS) {
      for (const sep of SEPARATORS) {
        for (const term of TERMINATORS) {
          const c = makeCase(JOINERS[j++ % JOINERS.length]);
          cases.push(c);
          lines.push(`${ts(lines.length)} ERROR login failed for ${key}${sep}${c.value}${term}`);
        }
      }
    }
    add('text.log', lines, cases);
  }
  {
    const lines = [];
    const cases = [];
    for (const key of KEYS) {
      const a = makeCase();
      const b = makeCase(' ');
      const c = makeCase();
      const d = makeCase();
      const e = makeCase('"');
      cases.push(a, b, c, d, e);
      lines.push(JSON.stringify({ time: ts(lines.length), level: 'error', msg: `login failed ${key}=${a.value}` }));
      lines.push(JSON.stringify({ time: ts(lines.length), level: 'error', msg: 'login failed', [key]: b.value }));
      lines.push(JSON.stringify({ time: ts(lines.length), level: 'error', msg: 'login failed', [key]: [c.value, c.markers[2]] }));
      lines.push(JSON.stringify({ time: ts(lines.length), level: 'error', msg: 'login failed', user: { creds: { [key]: d.value } } }));
      lines.push(JSON.stringify({ time: ts(lines.length), level: 'error', msg: `login {"${key}":"${e.value}"}` }));
    }
    add('json.log', lines, cases);
  }
  {
    const lines = [];
    const cases = [];
    for (const key of KEYS.filter((x) => /^[A-Za-z_][\w.-]*$/.test(x))) {
      const a = makeCase();
      const b = makeCase(' ');
      cases.push(a, b);
      lines.push(`${ts(lines.length)} ERROR rejected <${key}>${a.value}</${key}>`);
      lines.push(`${ts(lines.length)} ERROR rejected <cred ${key}="${b.value}"/>`);
    }
    add('xml.log', lines, cases);
  }
  {
    const lines = [];
    const cases = [];
    for (const key of KEYS) {
      const a = makeCase();
      const b = makeCase();
      const c = makeCase('%3B');
      cases.push(a, b, c);
      const ek = encodeURIComponent(key);
      lines.push(`${ts(lines.length)} ERROR form rejected body=user%3Dbob%26${ek}%3D${a.value}%26x%3D1`);
      lines.push(`${ts(lines.length)} ERROR GET /login?user=bob&${ek}=${b.value}&next=1 HTTP/1.1 failed`);
      lines.push(`${ts(lines.length)} ERROR redirect to https://app.example.com/cb?code=1&${ek}=${c.value}`);
    }
    add('urlenc.log', lines, cases);
  }
  {
    const lines = [];
    const cases = [];
    const headers = ['Authorization: Bearer ', 'Authorization: Basic ', 'authorization: bearer ', 'Proxy-Authorization: Digest response="',
      'Cookie: theme=dark; sess=', 'Set-Cookie: sid=', 'X-Auth-Token: ', 'Authorization: ', 'Bearer ', 'Cookie: '];
    for (const h of headers) {
      for (const joiner of ['', ',', ';', ' ', '=']) {
        const c = makeCase(joiner);
        cases.push(c);
        lines.push(`${ts(lines.length)} ERROR upstream rejected ${h}${c.value}; Path=/; HttpOnly`);
      }
    }
    add('headers.log', lines, cases);
  }
  {
    const lines = [];
    const cases = [];
    let records = 0;
    for (const key of KEYS) {
      for (const sep of ['=', ':', ': ', '=>']) {
        const c = makeCase(' ');
        cases.push(c);
        lines.push(`${ts(lines.length)} ERROR login failed ${key}${sep}`);
        lines.push(c.value);
        records += 1;
      }
    }
    for (const h of ['Authorization: Bearer', 'Authorization:', 'Cookie:', 'Set-Cookie:']) {
      const c = makeCase();
      cases.push(c);
      lines.push(`${ts(lines.length)} ERROR upstream rejected ${h}`);
      lines.push(`  ${c.value}`);
      records += 1;
    }
    add('continuation.log', lines, cases, records);
  }
  {
    const lines = [];
    const cases = [];
    for (const key of KEYS.filter((x) => !/\s/.test(x))) {
      const a = makeCase();
      const b = makeCase();
      const c = makeCase(',');
      cases.push(a, b, c);
      lines.push(`${ts(lines.length)} ERROR command failed: tool --${key} ${a.value} --verbose`);
      lines.push(`${ts(lines.length)} ERROR command failed: tool --${key}=${b.value} --verbose`);
      lines.push(`${ts(lines.length)} ERROR config rejected ${key}=[${c.value},${c.markers[0]}]`);
    }
    for (const flag of ['-p', '-P', '--pw=', '-pass ']) {
      const c = makeCase();
      cases.push(c);
      lines.push(`${ts(lines.length)} ERROR mysql -uroot ${flag}${c.value} db failed`);
    }
    add('cli.log', lines, cases);
  }
  {
    const lines = [];
    const cases = [];
    const hosts = ['web01.corp.example.com', 'db-qzhost01x', 'zz-qzhost02x.example.org'];
    for (let i = 0; i < 60; i++) {
      const c = makeCase();
      cases.push(c);
      lines.push(`Mar  1 10:${String(i).padStart(2, '0')}:00 ${hosts[i % 3]} app[12]: ERROR request_id=${c.value} session_id=${c.markers[1]} user_id=${c.markers[2]} failed`);
    }
    add('ids-hosts.log', lines, cases);
  }
  {
    const lines = [];
    const cases = [];
    const shapes = [
      (v) => `Traceback (most recent call last):\n  File "/srv/${v}/app.py", line 3, in login\nValueError: bad password ${v}`,
      (v) => `java.lang.IllegalStateException: token ${v}\n\tat com.example.Login.check(Login.java:42)\nCaused by: java.io.IOException: secret=${v}`,
    ];
    for (const shape of shapes) {
      for (let i = 0; i < 10; i++) {
        const c = makeCase();
        cases.push(c);
        lines.push(`${ts(lines.length)} ERROR handler crashed`);
        lines.push(shape(c.value));
      }
    }
    add('trace.log', lines, cases, 20);
  }
  mode = 'markers';
  return files;
}

// The forms in which a marker could appear in an output: as written, upper case, URL- and JSON-escaped, base64.
export function markerForms(m) {
  return [...new Set([m, m.toUpperCase(), encodeURIComponent(m), JSON.stringify(m).slice(1, -1), Buffer.from(m).toString('base64').replace(/=+$/, '')])];
}
