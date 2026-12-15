#!/usr/bin/env python3
"""Smoke test corner transform wiring and alpha-preserving perspective rendering."""
import json
import ssl
import struct
import sys
import urllib.request
import zlib

base = sys.argv[1].rstrip('/') if len(sys.argv) > 1 else 'http://localhost:8780'
ctx = ssl._create_unverified_context()


def req(path, **kw):
    return urllib.request.urlopen(urllib.request.Request(base + path, **kw), context=ctx, timeout=30)


def chunk(tag, data):
    return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data))


# A PNG with a transparent interior, not just transparent padding at the new bounds.
w = 8
line = b'\x00' + bytes([255, 0, 0, 255]) * 2 + bytes(16) + bytes([255, 0, 0, 255]) * 2
image = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, w, 8, 6, 0, 0, 0))
image += chunk(b'IDAT', zlib.compress(line * w)) + chunk(b'IEND', b'')
fields = {'H': json.dumps([[1, 0, 2], [0, 1, 2], [0, 0, 1]]), 'width': '12', 'height': '12', 'alpha': '1'}
body = b''.join(f'--warp\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in fields.items())
body += b'--warp\r\nContent-Disposition: form-data; name="image"; filename="source.png"\r\nContent-Type: image/png\r\n\r\n' + image + b'\r\n--warp--\r\n'
with req('/api/warp', data=body, headers={'Content-Type': 'multipart/form-data; boundary=warp'}) as r:
    assert r.headers.get_content_type() == 'image/png', 'Transform must return PNG with transparent padding'
    out = r.read()
assert struct.unpack('>II', out[16:24]) == (12, 12) and out[25] == 6, 'Expected a 12x12 RGBA image'
# Compare with a fully transparent input: the in-bounds pixels must not be filled by decoding.
clear = image[:33] + chunk(b'IDAT', zlib.compress(bytes(33 * w))) + chunk(b'IEND', b'')
with req('/api/warp', data=body.replace(image, clear), headers={'Content-Type': 'multipart/form-data; boundary=warp'}) as r:
    transparent_out = r.read()
# OpenCV/libpng writes zero scanline data for a transparent black image regardless of row filter.
pos = 8
compressed = b''
while pos < len(transparent_out):
    n = struct.unpack('>I', transparent_out[pos:pos + 4])[0]
    if transparent_out[pos + 4:pos + 8] == b'IDAT':
        compressed += transparent_out[pos + 8:pos + 8 + n]
    pos += n + 12
assert not any(zlib.decompress(compressed)), 'Transform must preserve existing transparency'
with req('/') as r:
    assert b'js/hc-transform.js?v=' in r.read(), 'Image layers transform script is not loaded'
print('PASS: corner transform script, RGBA warp, and existing alpha')
