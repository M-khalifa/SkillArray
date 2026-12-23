// Minimal zip reader: central directory, stored and deflate entries streamed. Entry names are only used to pick logs.

import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import zlib from 'node:zlib';

export class ZipFormatError extends Error {}

const MAX_ENTRY_BYTES = 4 * 1024 ** 3;
const MAX_RATIO = 1000;
const MAX_DIRECTORY_BYTES = 256 * 1024 ** 2;
const EOCD_SIZE = 22;
const MAX_COMMENT = 65535;
const SENTINEL = 0xffffffff;
const LOG_NAME_RE = /\.log(?:\.\d+|\.gz)?$/i;

export async function hasZipMagic(file) {
  const fh = await open(file, 'r');
  try {
    const magic = Buffer.alloc(4);
    const { bytesRead } = await fh.read(magic, 0, 4, 0);
    return bytesRead === 4 && magic[0] === 0x50 && magic[1] === 0x4b && magic[2] === 3 && magic[3] === 4;
  } finally {
    await fh.close();
  }
}

// Returns the readable log entries in central-directory order and the counts of skipped entries by reason.
export async function readZipDirectory(file) {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, EOCD_SIZE + MAX_COMMENT);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    const sig = Buffer.from([0x50, 0x4b, 5, 6]);
    let at = -1;
    for (let from = tailLen - EOCD_SIZE; from >= 0 && at < 0;) {
      const cand = tail.lastIndexOf(sig, from);
      if (cand < 0) break;
      from = cand - 1;
      if (cand + EOCD_SIZE + tail.readUInt16LE(cand + 20) !== tailLen) continue;
      const n = tail.readUInt16LE(cand + 10);
      const dSize = tail.readUInt32LE(cand + 12);
      const dOff = tail.readUInt32LE(cand + 16);
      if (n === 0xffff || dSize === SENTINEL || dOff === SENTINEL || (n === 0 && dSize === 0)) at = cand;
      else if (dOff + 4 <= size) {
        const probe = Buffer.alloc(4);
        await fh.read(probe, 0, 4, dOff);
        if (probe.readUInt32LE(0) === 0x02014b50) at = cand;
      }
    }
    if (at < 0) throw new ZipFormatError('no end record');
    const count = tail.readUInt16LE(at + 10);
    const dirSize = tail.readUInt32LE(at + 12);
    const dirOffset = tail.readUInt32LE(at + 16);
    const skipped = { not_log: 0, encrypted: 0, unsupported_method: 0, zip64: 0, damaged: 0 };
    if (count === 0xffff || dirSize === SENTINEL || dirOffset === SENTINEL) {
      skipped.zip64 = 1;
      return { entries: [], skipped };
    }
    if (dirSize > MAX_DIRECTORY_BYTES || dirOffset + dirSize > size) throw new ZipFormatError('bad directory');
    const dir = Buffer.alloc(dirSize);
    await fh.read(dir, 0, dirSize, dirOffset);
    const entries = [];
    const seen = new Set();
    let pos = 0;
    for (let i = 0; i < count; i++) {
      if (pos + 46 > dir.length || dir.readUInt32LE(pos) !== 0x02014b50) throw new ZipFormatError('bad entry');
      const flags = dir.readUInt16LE(pos + 8);
      const method = dir.readUInt16LE(pos + 10);
      const crc = dir.readUInt32LE(pos + 16);
      const csize = dir.readUInt32LE(pos + 20);
      const usize = dir.readUInt32LE(pos + 24);
      const nameLen = dir.readUInt16LE(pos + 28);
      const next = pos + 46 + nameLen + dir.readUInt16LE(pos + 30) + dir.readUInt16LE(pos + 32);
      if (next > dir.length) throw new ZipFormatError('bad entry');
      const localOffset = dir.readUInt32LE(pos + 42);
      const name = dir.toString(flags & 0x800 ? 'utf8' : 'latin1', pos + 46, pos + 46 + nameLen).replace(/\\/g, '/');
      pos = next;
      if (name.endsWith('/')) continue;
      if (!LOG_NAME_RE.test(name)) {
        skipped.not_log += 1;
      } else if ((flags & 1) || method === 99) {
        skipped.encrypted += 1;
      } else if (csize === SENTINEL || usize === SENTINEL || localOffset === SENTINEL) {
        skipped.zip64 += 1;
      } else if (method !== 0 && method !== 8) {
        skipped.unsupported_method += 1;
      } else if (usize > MAX_ENTRY_BYTES || (method === 0 && csize !== usize) || (csize > 0 && usize / csize > MAX_RATIO) || (csize === 0 && usize > 0)) {
        skipped.damaged += 1;
      } else if (seen.has(localOffset)) {
        skipped.damaged += 1;
      } else {
        seen.add(localOffset);
        const head = Buffer.alloc(30);
        const { bytesRead } = await fh.read(head, 0, 30, localOffset);
        const dataStart = localOffset + 30 + (bytesRead === 30 ? head.readUInt16LE(26) + head.readUInt16LE(28) : 0);
        if (bytesRead !== 30 || head.readUInt32LE(0) !== 0x04034b50 || dataStart + csize > size) skipped.damaged += 1;
        else entries.push({ method, crc, csize, usize, dataStart, gz: /\.gz$/i.test(name) });
      }
    }
    return { entries, skipped };
  } finally {
    await fh.close();
  }
}

function fault(code) {
  return Object.assign(new Error('zip entry check failed'), { code });
}

// Passes the entry's bytes through, cutting at the declared size and recording a size or CRC fault in `state`.
function checker(entry, state) {
  let total = 0;
  let crc = 0;
  const canCrc = typeof zlib.crc32 === 'function';
  return new Transform({
    transform(chunk, _enc, cb) {
      state.seen += chunk.length;
      if (state.fault) return cb();
      const room = entry.usize - total;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      total += part.length;
      if (canCrc) crc = zlib.crc32(part, crc);
      if (chunk.length > room) {
        state.fault = fault('ERR_ZIP_SIZE');
        for (const s of state.upstream) s.destroy();
        cb(null, part);
        this.end();
        return undefined;
      }
      return cb(null, part);
    },
    flush(cb) {
      if (!state.fault && total !== entry.usize) state.fault = fault('ERR_ZIP_SIZE');
      else if (!state.fault && canCrc && crc >>> 0 !== entry.crc) state.fault = fault('ERR_ZIP_CRC');
      cb();
    },
  });
}

// Raw byte chunks of one entry (an inner .gz is unpacked too); a size or CRC fault is thrown after the last chunk.
export async function* openZipEntry(file, entry, ctx) {
  ctx.gz = entry.method === 8 || entry.gz;
  const raw = entry.csize === 0 ? Readable.from([]) : createReadStream(file, { start: entry.dataStart, end: entry.dataStart + entry.csize - 1, highWaterMark: 1 << 16 });
  const state = { fault: null, seen: 0, upstream: [] };
  const stages = [raw];
  if (entry.method === 8 && entry.csize > 0) stages.push(zlib.createInflateRaw());
  state.upstream = [...stages];
  stages.push(checker(entry, state));
  if (entry.gz) stages.push(zlib.createGunzip());
  const last = stages[stages.length - 1];
  for (let i = 0; i < stages.length - 1; i++) {
    stages[i].on('error', (e) => last.destroy(e));
    stages[i].pipe(stages[i + 1]);
  }
  try {
    for await (const chunk of last) {
      ctx.bytesRead = raw.bytesRead ?? 0;
      yield chunk;
    }
    ctx.bytesRead = raw.bytesRead ?? 0;
    if (state.fault) throw state.fault;
  } catch (err) {
    throw state.fault ?? err;
  } finally {
    ctx.zipBytesSeen = state.seen;
    for (const s of stages) s.destroy();
  }
}
