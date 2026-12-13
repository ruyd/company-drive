// Writes this drive's address, name and a one-time setup code into the Windows app's download, so the app
// can connect on first launch (windows/app/src/setup.rs).
//
// The exe carries a 4096-byte slot that starts and ends with MARKER, spaces in between. It is overwritten in
// place with JSON padded with spaces. The exe isn't signed (yet) and Windows doesn't check a user-mode exe's
// PE checksum, so nothing else needs updating. When the exe gets signed, this has to move to the unsigned
// attribute area of the signature instead (the way installers carry per-download data).
export const MARKER = '#CDWIN1#';
export const SLOT_SIZE = 4096;

export function personalizeExe(file: ArrayBuffer, config: { v: '1'; drive: string; name: string; code: string }): Uint8Array | null {
  const bytes = new Uint8Array(file);
  const marker = new TextEncoder().encode(MARKER);
  // native indexOf jumps between '#' bytes: fast enough for a free Worker's CPU budget on a 1.5 MB exe
  const found: number[] = [];
  for (let i = bytes.indexOf(marker[0]); i !== -1 && i + marker.length <= bytes.length; i = bytes.indexOf(marker[0], i + 1)) {
    let match = true;
    for (let j = 1; j < marker.length; j++) if (bytes[i + j] !== marker[j]) { match = false; break; }
    if (!match) continue;
    found.push(i);
    if (found.length > 2) return null;
  }
  if (found.length !== 2 || found[1] - found[0] !== SLOT_SIZE - marker.length) return null;
  const json = new TextEncoder().encode(JSON.stringify(config));
  if (json.length > SLOT_SIZE) return null;
  const out = bytes.slice();
  out.fill(0x20, found[0], found[0] + SLOT_SIZE);
  out.set(json, found[0]);
  return out;
}
