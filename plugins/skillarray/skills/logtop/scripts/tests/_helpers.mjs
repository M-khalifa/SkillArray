import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanLogs, finalizeDigest } from '../digest.mjs';

export async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logtop-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// Writes each entry of `files` ({ name: text | Buffer }) and returns the digest.
export async function digestOfFiles(files, options = {}) {
  return withDir(async (dir) => {
    const paths = [];
    for (const [name, content] of Object.entries(files)) {
      const p = path.join(dir, name);
      await fs.writeFile(p, content);
      if (options.mtime) await fs.utimes(p, options.mtime, options.mtime);
      paths.push(p);
    }
    const d = finalizeDigest(await scanLogs(paths, { year: 2025, ...options }));
    // a new warning code or reason that the output validator does not know would silently become <invalid>
    if (d.privacy.suppressed.invalid_fields !== 0) throw new Error(`invalid output fields: ${d.privacy.suppressed.invalid_fields}`);
    return d;
  });
}

export async function digestOfText(text, options = {}) {
  return digestOfFiles({ 'x.log': text }, options);
}

const pad = (n) => String(n).padStart(2, '0');

// Syslog line at 2025-03-10 HH:MM:SS from `host`.
export function sys(h, m, host, msg, s = 0) {
  return `Mar 10 ${pad(h)}:${pad(m)}:${pad(s)} ${host} ${msg}`;
}

// ISO line at 2025-03-10 HH:MM:SS.
export function iso(h, m, msg, s = 0) {
  return `2025-03-10 ${pad(h)}:${pad(m)}:${pad(s)} ${msg}`;
}
