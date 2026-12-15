"""Board geometry from photos: board outline (Auto Border) and copper pours (Fill from photo).

Both take a photo already rendered by the browser into the board's world frame (so the
result maps straight back to world coordinates by the caller's scale/offset).

  POST /api/auto-border  image + meta{pxPerMm}             -> {pts:[{x,y,t:"s"|"c"}]}
  POST /api/pour-fill    image + meta{pxPerMm, seed:[x,y], tol, minNeckMm}
                                                            -> {pts:[{x,y,t:"s"}], areaMm2}
"""
import json
import math

import cv2
import numpy as np
from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from starlette.concurrency import run_in_threadpool

from . import align as aligner

router = APIRouter()


def _decode(raw):
    img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    if img is None or max(img.shape[:2]) > 4200 or min(img.shape[:2]) < 32:
        raise ValueError("image must decode and be 32..4200 px")
    return img


def _anchors(contour, eps_px, sharp_deg):
    """simplify a closed contour; vertices that turn sharply are 'sharp', the rest 'curve'"""
    ap = cv2.approxPolyDP(contour.reshape(-1, 1, 2).astype(np.int32), eps_px, True).reshape(-1, 2).astype(float)
    n = len(ap)
    out = []
    for i in range(n):
        p, a, b = ap[i], ap[i - 1], ap[(i + 1) % n]
        v1, v2 = p - a, b - p
        l1, l2 = np.hypot(*v1), np.hypot(*v2)
        turn = 0.0
        if l1 > 0 and l2 > 0:
            c = float(np.clip(np.dot(v1, v2) / (l1 * l2), -1, 1))
            turn = math.degrees(math.acos(c))
        out.append({"x": float(p[0]), "y": float(p[1]), "t": "s" if turn >= sharp_deg else "c"})
    return out


@router.post("/api/auto-border")
async def auto_border(image: UploadFile = File(...), meta: str = Form(...)):
    try:
        m = json.loads(meta)
        pxmm = float(m["pxPerMm"])
        raw = await image.read(30 << 20)

        def run():
            img = _decode(raw)
            # black (outside the rendered photo) must count as background
            mask, c = aligner.board_mask(img)
            if c is None or cv2.contourArea(c) < img.shape[0] * img.shape[1] * 0.02:
                raise ValueError("no board found in the photo")
            # parts, silkscreen and holes on the edge bite into the colour mask: close every
            # notch narrower than closeMm (real board notches are wider), then re-take the edge
            k = max(3, int(float(m.get("closeMm", 10.0)) * pxmm) | 1)
            pad = k
            big = cv2.copyMakeBorder(mask, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=0)
            big = cv2.morphologyEx(big, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
            mask = big[pad:-pad, pad:-pad]
            cs, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
            c = max(cs, key=cv2.contourArea)
            pts = _anchors(c, max(1.0, float(m.get("tolMm", 0.25)) * pxmm), float(m.get("sharpDeg", 40)))
            return {"pts": pts, "areaMm2": round(cv2.contourArea(c) / pxmm / pxmm, 1)}
        return await run_in_threadpool(run)
    except (ValueError, KeyError, TypeError, cv2.error) as e:
        raise HTTPException(400, str(e)) from e


@router.post("/api/pour-fill")
async def pour_fill(image: UploadFile = File(...), meta: str = Form(...)):
    try:
        m = json.loads(meta)
        pxmm = float(m["pxPerMm"])
        sx, sy = int(m["seed"][0]), int(m["seed"][1])
        tol = max(2, min(60, int(m.get("tol", 14))))
        neck = max(0.0, float(m.get("minNeckMm", 0.6)))
        raw = await image.read(30 << 20)

        def run():
            img = _decode(raw)
            h, w = img.shape[:2]
            if not (0 <= sx < w and 0 <= sy < h):
                raise ValueError("seed outside the image")
            sm = cv2.bilateralFilter(img, 7, 40, 7)
            ff = np.zeros((h + 2, w + 2), np.uint8)
            flags = 4 | cv2.FLOODFILL_MASK_ONLY | cv2.FLOODFILL_FIXED_RANGE | (255 << 8)
            cv2.floodFill(sm, ff, (sx, sy), (0, 0, 0), (tol,) * 3, (tol,) * 3, flags)
            reg = ff[1:-1, 1:-1]
            if m.get("clip"):   # keep the pour inside the board outline
                clip = np.zeros((h, w), np.uint8)
                cv2.fillPoly(clip, [np.array(m["clip"], np.int32)], 255)
                reg = cv2.bitwise_and(reg, clip)
            # cut thin necks (traces leaving the pour) so only the area itself remains
            k = max(3, int(neck * pxmm) | 1)
            reg = cv2.morphologyEx(reg, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
            reg = cv2.morphologyEx(reg, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
            n, lab = cv2.connectedComponents(reg)
            if n < 2:
                raise ValueError("nothing filled — click inside the copper area or raise the tolerance")
            if lab[sy, sx] == 0:
                ys, xs = np.nonzero(lab)
                i = int(np.argmin((xs - sx) ** 2 + (ys - sy) ** 2))
                keep = lab[ys[i], xs[i]]
            else:
                keep = lab[sy, sx]
            one = (lab == keep).astype(np.uint8)
            area = float(one.sum()) / pxmm / pxmm
            if one.sum() > 0.6 * w * h:
                raise ValueError("fill leaked over most of the board — lower the tolerance")
            cs, _ = cv2.findContours(one, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
            c = max(cs, key=cv2.contourArea)
            pts = _anchors(c, max(1.0, 0.15 * pxmm), 0)
            return {"pts": pts, "areaMm2": round(area, 1)}
        return await run_in_threadpool(run)
    except (ValueError, KeyError, TypeError, IndexError, cv2.error) as e:
        raise HTTPException(400, str(e)) from e
