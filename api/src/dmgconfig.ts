// Writes this drive's address and a one-time setup code into the Mac app's download, so the app can
// connect on first launch without going back to the browser.
//
// The download is a template disk image (mac/scripts/release.sh): uncompressed (UDRO), not signed itself,
// holding the notarized, stapled app and a hidden ".setup.config" of PLACEHOLDER_SIZE bytes that starts
// and ends with MARKER. The app keeps its own signature and notarization; only the image changes. Here the
// placeholder is overwritten in place with JSON padded by spaces, and the image's checksums are updated:
//   - the CRC32 of the partition (blkx) holding the file, stored in that partition's "mish" table in the
//     image's property list (base64), and
//   - the master checksum in the 512-byte "koly" trailer: the CRC32 of every partition's CRC32.
// The partition CRC covers its raw chunks as stored and its zero-fill chunks as zeros ("ignore" chunks
// are left out). It is updated without reading the partition again (a free Worker has about 10 ms of
// CPU): CRC32 is linear, so new = old ^ crc(old placeholder ^ new placeholder, then the bytes after it).

export const MARKER = '#CDCFG1#';
export const PLACEHOLDER_SIZE = 4096;

const POLY = 0xedb88320;
const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ POLY : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

// CRC32 without the initial and final inversion (its linear part).
function crcRaw(bytes: Uint8Array, crc = 0): number {
  for (let i = 0; i < bytes.length; i++) crc = TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return crc >>> 0;
}
const crc32 = (bytes: Uint8Array) => (crcRaw(bytes, 0xffffffff) ^ 0xffffffff) >>> 0;

// a * b modulo the CRC polynomial (zlib's multmodp), and x^(n * 2^k) modulo it (x2nmodp).
function multmodp(a: number, b: number): number {
  let m = 0x80000000;
  let p = 0;
  for (;;) {
    if (a & m) {
      p ^= b;
      if ((a & (m - 1)) === 0) break;
    }
    m >>>= 1;
    b = b & 1 ? (b >>> 1) ^ POLY : b >>> 1;
  }
  return p >>> 0;
}
const X2N = (() => {
  const t = new Uint32Array(32);
  let p = 0x40000000; // x^1
  t[0] = p;
  for (let n = 1; n < 32; n++) t[n] = p = multmodp(p, p);
  return t;
})();
function x2nmodp(n: number, k: number): number {
  let p = 0x80000000; // x^0
  while (n) {
    if (n & 1) p = multmodp(X2N[k & 31], p);
    n = Math.floor(n / 2);
    k++;
  }
  return p;
}
// The linear CRC of `crc`'s message followed by `zeros` zero bytes.
const shiftZeros = (crc: number, zeros: number) => multmodp(x2nmodp(zeros, 3), crc);

function find(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  const first = needle[0];
  outer: for (let i = hay.indexOf(first, from); i !== -1 && i <= hay.length - needle.length; i = hay.indexOf(first, i + 1)) {
    for (let j = 1; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b: Uint8Array, o: number) => u32(b, o) * 2 ** 32 + u32(b, o + 4);
const put32 = (b: Uint8Array, o: number, v: number) => {
  b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 0xff; b[o + 2] = (v >>> 8) & 0xff; b[o + 3] = v & 0xff;
};

const fromB64 = (s: string) => Uint8Array.from(atob(s.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
function toB64Like(bytes: Uint8Array, original: string): string {
  // same characters in the same places, so the property list keeps its length and layout
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = btoa(bin);
  let i = 0;
  return original.replace(/[^\s]/g, () => b64[i++]);
}

// The template with `config` written in, or null when `file` is no template (an older or hand-made DMG).
export function personalizeDmg(file: ArrayBuffer, config: Record<string, string>): Uint8Array | null {
  const d = new Uint8Array(file.slice(0));
  const marker = new TextEncoder().encode(MARKER);
  const at = find(d, marker);
  if (at < 0 || find(d, marker, at + PLACEHOLDER_SIZE - marker.length) !== at + PLACEHOLDER_SIZE - marker.length) return null;
  const json = new TextEncoder().encode(JSON.stringify(config));
  if (json.length > PLACEHOLDER_SIZE) return null;

  const k = d.length - 512;
  if (u32(d, k) !== 0x6b6f6c79 /* koly */) return null;
  const xmlOffset = u64(d, k + 216);
  const xmlLength = u64(d, k + 224);
  const xml = new TextDecoder().decode(d.subarray(xmlOffset, xmlOffset + xmlLength));
  const blkxStart = xml.indexOf('<key>blkx</key>');
  const blkxEnd = xml.indexOf('</array>', blkxStart);
  if (blkxStart < 0 || blkxEnd < 0) return null;

  // every partition's mish table, where its base64 sits in the property list
  const tables: { start: number; text: string; mish: Uint8Array }[] = [];
  const re = /<key>Data<\/key>\s*<data>([\s\S]*?)<\/data>/g;
  re.lastIndex = blkxStart;
  for (let m = re.exec(xml); m && m.index < blkxEnd; m = re.exec(xml)) {
    tables.push({ start: m.index + m[0].indexOf('<data>') + 6, text: m[1], mish: fromB64(m[1]) });
  }

  // the partition holding the placeholder, and how many checksummed bytes follow it there
  const end = at + PLACEHOLDER_SIZE;
  let target = -1;
  let after = 0;
  for (let t = 0; t < tables.length && target < 0; t++) {
    const m = tables[t].mish;
    if (u32(m, 64) !== 2) continue; // not CRC32
    const n = u32(m, 200);
    let streamAtStart = -1;
    let stream = 0;
    let streamAtEnd = -1;
    for (let i = 0; i < n; i++) {
      const o = 204 + i * 40;
      const type = u32(m, o);
      if (type === 0xffffffff) break;
      const sectors = u64(m, o + 16);
      const off = u64(m, o + 24);
      const len = u64(m, o + 32);
      if (type === 1) {
        if (at >= off && at < off + len) streamAtStart = stream + (at - off);
        if (end > off && end <= off + len) streamAtEnd = stream + (end - off);
        stream += len;
      } else if (type === 0) {
        stream += sectors * 512;
      } else if (type !== 2) {
        return null; // compressed: not a template
      }
    }
    if (streamAtStart >= 0 && streamAtEnd >= 0) {
      if (streamAtEnd - streamAtStart !== PLACEHOLDER_SIZE) return null;
      target = t;
      after = stream - streamAtEnd;
    }
  }
  if (target < 0) return null;

  // write the config and update the partition's checksum by the difference alone
  const diff = new Uint8Array(PLACEHOLDER_SIZE);
  for (let i = 0; i < PLACEHOLDER_SIZE; i++) {
    const next = i < json.length ? json[i] : 0x20;
    diff[i] = d[at + i] ^ next;
    d[at + i] = next;
  }
  const t = tables[target];
  put32(t.mish, 72, (u32(t.mish, 72) ^ shiftZeros(crcRaw(diff), after)) >>> 0);
  const text = toB64Like(t.mish, t.text);
  const enc = new TextEncoder().encode(text);
  const textAt = new TextEncoder().encode(xml.slice(0, t.start)).length;
  if (enc.length !== new TextEncoder().encode(t.text).length) return null;
  d.set(enc, xmlOffset + textAt);

  // master checksum: CRC32 of every partition's CRC32, in order
  const all = new Uint8Array(tables.length * 4);
  tables.forEach((x, i) => put32(all, i * 4, u32(x.mish, 72)));
  put32(d, k + 360, crc32(all));
  return d;
}
