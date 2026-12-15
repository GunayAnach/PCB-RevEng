"""Conservative photo-to-copper proposals; never writes the project."""
from collections import defaultdict, deque
from itertools import combinations
import json
import math

import cv2
import numpy as np
from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from starlette.concurrency import run_in_threadpool

router = APIRouter()


def seed(labels, x, y, r):
    h, w = labels.shape
    if not (0 <= x < w and 0 <= y < h):
        return None
    y0, x0 = max(0, y-r), max(0, x-r)
    yy, xx = np.nonzero(labels[y0:min(h,y+r+1),x0:min(w,x+r+1)])
    if not len(xx):
        return None
    yy, xx = yy+y0, xx+x0
    ds = (yy-y)**2 + (xx-x)**2
    i = int(np.argmin(ds))
    return (int(xx[i]), int(yy[i])) if ds[i] <= r*r else None


def path_on_mask(labels, label, a, b):
    q = deque([a]); prev = {a: None}; h, w = labels.shape
    while q:
        p = q.popleft()
        if p == b:
            break
        x, y = p
        for nx, ny in ((x+1,y),(x-1,y),(x,y+1),(x,y-1)):
            n = (nx, ny)
            if 0 <= nx < w and 0 <= ny < h and n not in prev and labels[ny,nx] == label:
                prev[n] = p
                q.append(n)
    if b not in prev:
        return []
    out = []; p = b
    while p is not None:
        out.append(p); p = prev[p]
    return cv2.approxPolyDP(np.array(out[::-1], np.int32), 1.1, False).reshape(-1,2).tolist()


def proposals(img, options):
    if img is None or max(img.shape[:2]) > 1650 or min(img.shape[:2]) < 24:
        raise ValueError('Expected a decoded image between 24 and 1650 pixels per side')
    anchors = options.get('anchors')
    if not isinstance(anchors,list) or len(anchors) > 800:
        raise ValueError('Expected at most 800 pad/via anchors per side')
    polarity = options.get('polarity','bright')
    if polarity not in ('bright','dark'):
        raise ValueError('Invalid copper contrast polarity')
    sensitivity = int(options.get('sensitivity',12))
    if not 4 <= sensitivity <= 40:
        raise ValueError('Invalid copper contrast threshold')
    grey = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    grey = cv2.medianBlur(grey, 3)
    if polarity == 'dark':
        grey = 255-grey
    # Top-hat isolates narrow positive contrast against the local solder mask.
    # Include a global high-contrast mask only when the photo is very clearly bimodal.
    k = max(15, min(81, (int(options.get('scale',20)*1.7)|1)))
    top = cv2.morphologyEx(grey, cv2.MORPH_TOPHAT, cv2.getStructuringElement(cv2.MORPH_ELLIPSE,(k,k)))
    mask = np.uint8(top >= sensitivity)
    q05,q95 = np.percentile(grey,[5,95])
    if q95-q05 >= 65:
        _, binary = cv2.threshold(grey,0,1,cv2.THRESH_BINARY|cv2.THRESH_OTSU)
        occupancy = float(binary.mean())
        if .003 < occupancy < .28:
            mask |= binary
    # 4-connectivity rejects diagonal pixel contact; never close gaps by dilation.
    _, labels, stats, _ = cv2.connectedComponentsWithStats(mask,connectivity=4)
    groups=defaultdict(list); all_ids=set(); linked=set(); routes=[]; review=[]; anchor_geom=[]
    for a in anchors:
        ident=a['id']; x=round(float(a['x'])); y=round(float(a['y'])); r=max(1,min(10,round(float(a['r']))))
        anchor_geom.append((ident,x,y,r))
        if not isinstance(ident,str) or len(ident)>100 or ident in all_ids:
            raise ValueError('Invalid or duplicate anchor')
        all_ids.add(ident)
        p=seed(labels,x,y,r)
        if p is not None:
            groups[labels[p[1],p[0]]].append((ident,p,(x,y)))
    for lab,members in groups.items():
        if len(members)<2:
            continue
        if len(members)>8 or stats[lab,cv2.CC_STAT_AREA]>min(32000,grey.size*.16):
            review.append({'anchors':[m[0] for m in members], 'reason':'Broad copper or merged image features; verify manually'}); continue
        pairs=sorted(combinations(members,2),key=lambda ab: math.dist(ab[0][1],ab[1][1]))
        parent={a[0]:a[0] for a in members}
        def root(x):
            while parent[x]!=x:
                x=parent[x]
            return x
        for (aid,a,ac),(bid,b,bc) in pairs:
            if root(aid)==root(bid) or math.dist(a,b)<3 or len(routes)>=80:
                continue
            pts=path_on_mask(labels,lab,a,b)
            if len(pts)<2:
                continue
            if list(ac)!=pts[0]: pts.insert(0,list(ac))
            if list(bc)!=pts[-1]: pts.append(list(bc))
            # Reject shortcuts: a copper path much longer than the straight pad-to-pad distance,
            # or one that runs over another pad/via, is more likely noise than the real track.
            length=sum(math.dist(pts[i],pts[i+1]) for i in range(len(pts)-1))
            if length > 1.5*math.dist(ac,bc)+4:
                review.append({'anchors':[aid,bid],'reason':'Indirect copper path; verify manually'}); continue
            if any(oid not in (aid,bid) and any(math.dist(pt,(ox,oy))<=max(3,orad+1) for pt in pts[1:-1]) for oid,ox,oy,orad in anchor_geom):
                review.append({'anchors':[aid,bid],'reason':'Route passes another pad or via; verify manually'}); continue
            routes.append({'a':aid,'b':bid,'points':pts}); linked.update((aid,bid)); parent[root(aid)]=root(bid)
    return {'routes':routes,'unmatched':sorted(all_ids-linked),'review':review}


@router.post('/api/auto-trace')
async def auto_trace(image: UploadFile=File(...), anchors: str=Form(...)):
    if len(anchors)>100000:
        raise HTTPException(413,'Too many anchors')
    raw=await image.read(9*1024*1024)
    if len(raw)>=9*1024*1024:
        raise HTTPException(413,'Photo too large')
    try:
        options=json.loads(anchors)
        def run():
            img=cv2.imdecode(np.frombuffer(raw,np.uint8),cv2.IMREAD_COLOR)
            return proposals(img,options)
        return await run_in_threadpool(run)
    except (ValueError,TypeError,KeyError,AttributeError,OverflowError,cv2.error) as e:
        raise HTTPException(400,str(e)) from e
