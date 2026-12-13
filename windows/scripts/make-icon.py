"""Makes the Windows app's icon from the shared app icon, without Windows tools:
windows/app/assets/app.ico (16-256 px) and app.res (a compiled resource with that icon, linked into the exe by
build.rs, so Explorer, the taskbar and Settings > Apps show it). Run again after changing mac/resources/app-icon.png.

Needs Pillow. The .res format: an empty first entry, then one RT_ICON (3) per image and an RT_GROUP_ICON (14)
listing them; each entry is a 32-byte header plus data, padded to 4 bytes.
"""
import io, struct, sys
from pathlib import Path
from PIL import Image

repo = Path(__file__).resolve().parents[2]
src = Image.open(repo / 'mac/resources/app-icon.png').convert('RGBA')
# the shared icon has the macOS margin (100 px on 1024): crop to the tile so it fills Windows' square
tile = src.crop((96, 96, 928, 928))
sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
out = repo / 'windows/app/assets'
tile.save(out / 'app.ico', sizes=[(s, s) for s in sizes])

images = []
for s in sizes:
    buf = io.BytesIO()
    tile.resize((s, s), Image.LANCZOS).save(buf, 'PNG')
    images.append((s, buf.getvalue()))

def entry(rtype, rid, data, flags):
    header = struct.pack('<IIHHHHIHHII', len(data), 32, 0xFFFF, rtype, 0xFFFF, rid, 0, flags, 0x0409, 0, 0)
    pad = b'\0' * ((4 - len(data) % 4) % 4)
    return header + data + pad

res = entry(0, 0, b'', 0)[:32]  # the empty first entry
for i, (s, png) in enumerate(images, start=1):
    res += entry(3, i, png, 0x1010)
group = struct.pack('<HHH', 0, 1, len(images))
for i, (s, png) in enumerate(images, start=1):
    group += struct.pack('<BBBBHHIH', s % 256, s % 256, 0, 0, 1, 32, len(png), i)
res += entry(14, 1, group, 0x1030)
(out / 'app.res').write_bytes(res)
print(f"app.ico and app.res ({len(res)} bytes, {len(images)} sizes)")
