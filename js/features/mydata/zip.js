// Reads zip files (KMZ, zipped shapefiles) with the browser's own inflate.
// Guards against zip bombs: what comes out is counted as it is inflated, never
// trusted from the header, and stops at LIMITS.unzipped for the whole archive.

import { ImportError, LIMITS } from './base.js';

const CRC = new Uint32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Inflate raw deflate data, giving up past `limit` bytes. Returns null when over it. */
export async function inflateRaw(bytes, limit) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Bytes of a zip -> [{ name, bytes }] for the entries `want(name)` accepts. */
export async function unzip(bytes, want = () => true, limit = LIMITS.unzipped) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const broken = () => new ImportError('This zip file is damaged or was not fully downloaded.');
  // The directory sits at the end, before a comment of up to 64 kB
  let end = bytes.length - 22;
  for (const stop = Math.max(0, end - 65535); end >= stop && v.getUint32(end, true) !== 0x06054b50; end--);
  if (end < 0 || v.getUint32(end, true) !== 0x06054b50) throw broken();
  const count = v.getUint16(end + 10, true);
  let p = v.getUint32(end + 16, true);
  if (count === 0xffff || p === 0xffffffff) throw new ImportError('This zip file uses the Zip64 format, which is not supported. Unzip it first and drop the files inside.');
  if (count > LIMITS.entries) throw new ImportError(`This zip file holds ${count} files, which is too many. Unzip it first.`);

  const out = [];
  let left = limit;
  for (let i = 0; i < count; i++) {
    if (p + 46 > bytes.length || v.getUint32(p, true) !== 0x02014b50) throw broken();
    const flags = v.getUint16(p + 8, true), method = v.getUint16(p + 10, true), crc = v.getUint32(p + 16, true), packed = v.getUint32(p + 20, true);
    const n = v.getUint16(p + 28, true), extra = v.getUint16(p + 30, true), comment = v.getUint16(p + 32, true), local = v.getUint32(p + 42, true);
    const name = new TextDecoder(flags & 0x800 ? 'utf-8' : 'windows-1252').decode(bytes.subarray(p + 46, p + 46 + n));
    p += 46 + n + extra + comment;
    if (name.endsWith('/') || /(^|\/)(__MACOSX\/|\.)/.test(name) || !want(name)) continue;
    const short = name.slice(0, 80);
    if (flags & 1) throw new ImportError(`"${short}" in this zip file is locked with a password. Unzip it first.`);
    if (method !== 0 && method !== 8) throw new ImportError(`"${short}" in this zip file is packed in a way the browser can't open. Unzip it first.`);
    if (local + 30 > bytes.length || v.getUint32(local, true) !== 0x04034b50) throw broken();
    const from = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    if (from + packed > bytes.length) throw broken();
    const raw = bytes.subarray(from, from + packed);
    let data;
    try {
      data = method === 0 ? (raw.length <= left ? raw.slice() : null) : await inflateRaw(raw, left);
    } catch {
      throw broken();
    }
    if (!data) throw new ImportError(`This zip file unpacks to more than ${Math.round(limit / 1048576)} MB, so it was not opened.`);
    if (crc32(data) !== crc) throw broken();
    left -= data.length;
    out.push({ name, bytes: data });
  }
  return out;
}
