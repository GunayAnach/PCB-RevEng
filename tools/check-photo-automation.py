"""Smoke the served UI and the real image-to-route API against a copper fixture."""
import json
import ssl
import struct
import sys
import urllib.request
import zlib

BASE = sys.argv[1] if len(sys.argv) > 1 else 'https://192.168.2.170:8443'
CTX = ssl._create_unverified_context()

def png():
    def chunk(k, data):
        return struct.pack('>I', len(data)) + k + data + struct.pack('>I', zlib.crc32(k + data))
    rows = []
    for y in range(130):
        row = bytearray()
        for x in range(180):
            copper = ((20 <= x <= 90 and abs(y-35) <= 3) or (abs(x-90) <= 3 and 35 <= y <= 90) or (90 <= x <= 150 and abs(y-90) <= 3) or (abs(x-30) <= 4 and abs(y-110) <= 4))
            row.extend((120,205,120) if copper else (15,60,15))
        rows.append(b'\x00'+row)
    return b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>2I5B',180,130,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(b''.join(rows)))+chunk(b'IEND',b'')

def call(path, data=None):
    return urllib.request.urlopen(urllib.request.Request(BASE+path,data=data,headers={'Content-Type':'multipart/form-data; boundary=automationfixture'}),context=CTX,timeout=20).read()

page=call('/').decode()
assert 'AutoPlace Parts</button>' in page and 'AutoTrace</button>' in page, 'Photo automation buttons are not served'
meta=json.dumps({'polarity':'bright','anchors':[{'id':'pad-a','x':20,'y':35,'r':3},{'id':'via-v','x':150,'y':90,'r':3},{'id':'isolated-pad','x':30,'y':110,'r':3}]})
data=(b'--automationfixture\r\nContent-Disposition: form-data; name="anchors"\r\n\r\n'+meta.encode()+b'\r\n--automationfixture\r\nContent-Disposition: form-data; name="image"; filename="copper.png"\r\nContent-Type: image/png\r\n\r\n'+png()+b'\r\n--automationfixture--\r\n')
result=json.loads(call('/api/auto-trace',data))
assert len(result['routes'])==1,result
r=result['routes'][0]
assert {r['a'],r['b']}=={'pad-a','via-v'},r
assert len(r['points'])>=4 and any(abs(x-90)<10 and 40<y<90 for x,y in r['points']),r
assert 'isolated-pad' in result['unmatched'],result
print('Both buttons served; L-shaped copper routed from pad to via; isolated pad left open')
