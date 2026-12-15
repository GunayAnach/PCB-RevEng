"""Via detection from aligned front/back photos (both rendered into the same frame).

A via goes through the board, so it must show on BOTH sides. On cheap boards vias are small
(~0.5 mm ring, ~0.2 mm hole) and on the solder side often tented (only a faint bump), so a
generic "dark spot" filter drowns in pad gaps and part edges. Instead:

  1. Templates are LEARNED from vias the user already placed (≥3; refined to the darkest point,
     averaged over 4 rotations so they are symmetric). Fallback: a synthetic ring template.
  2. Front candidates = normalized cross-correlation peaks with the front template.
  3. Each candidate is confirmed on the back by the best back-template match within `tol_mm`
     (absorbs residual front/back misalignment).
  4. Exclusion mask (existing vias, pads, component bodies) is supplied by the caller.
"""
import json

import cv2
import numpy as np
from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from starlette.concurrency import run_in_threadpool

router = APIRouter()


def _synthetic(half, px_per_mm, hole_mm, ring_mm, dark_centre=True):
    yy, xx = np.mgrid[-half:half + 1, -half:half + 1]
    r = np.hypot(xx, yy) / px_per_mm
    t = np.full(r.shape, 0.5, np.float32)
    t[r <= ring_mm / 2] = 0.8
    t[r <= hole_mm / 2] = 0.1 if dark_centre else 0.9
    return cv2.GaussianBlur(t, (0, 0), 1.0)


def _patch(g, x, y, half):
    if x - half < 0 or y - half < 0 or x + half >= g.shape[1] or y + half >= g.shape[0]:
        return None
    return g[y - half:y + half + 1, x - half:x + half + 1].astype(np.float32)


def _learn(g, pts, half, refine):
    acc, n = None, 0
    for x, y in pts:
        x, y = int(round(x)), int(round(y))
        if refine:   # snap to the darkest pixel nearby (the hole)
            w = cv2.GaussianBlur(g, (0, 0), 1.2)[max(0, y - refine):y + refine + 1, max(0, x - refine):x + refine + 1]
            if w.size:
                dy, dx = np.unravel_index(int(np.argmin(w)), w.shape)
                x, y = max(0, x - refine) + dx, max(0, y - refine) + dy
        p = _patch(g, x, y, half)
        if p is None:
            continue
        p = (p - p.mean()) / (p.std() + 1e-3)
        for k in range(4):
            acc = np.rot90(p, k) if acc is None else acc + np.rot90(p, k)
            n += 1
    return None if acc is None else (acc / n).astype(np.float32)


def _ncc(g, tpl):
    half = tpl.shape[0] // 2
    r = cv2.matchTemplate(g.astype(np.float32), tpl, cv2.TM_CCOEFF_NORMED)
    out = np.full(g.shape, -1, np.float32)
    out[half:half + r.shape[0], half:half + r.shape[1]] = r
    return out


def detect(front, back, px_per_mm, exclude=None, known=None, tol_mm=0.45, hole_mm=0.25, ring_mm=0.55,
           min_front=0.55, min_back=0.35):
    gF = cv2.cvtColor(front, cv2.COLOR_BGR2GRAY)
    gB = cv2.cvtColor(back, cv2.COLOR_BGR2GRAY)
    half = max(4, int(round(ring_mm * 0.9 * px_per_mm)))
    tol = max(2, int(round(tol_mm * px_per_mm)))
    known = [k for k in (known or []) if half <= k[0] < gF.shape[1] - half and half <= k[1] < gF.shape[0] - half]
    learned = len(known) >= 3
    tF = _learn(gF, known, half, refine=max(2, int(0.15 * px_per_mm))) if learned else _synthetic(half, px_per_mm, hole_mm, ring_mm)
    rF = _ncc(gF, tF)
    valid = (gF > 0) & (gB > 0)
    if exclude is not None:
        valid &= ~exclude
    rF[~valid] = -1
    # back template: learn from the back at each known via, after finding its best local offset
    if learned:
        tB0 = _synthetic(half, px_per_mm, hole_mm, ring_mm, dark_centre=False)
        bpts = []
        for x, y in known:
            x, y = int(x), int(y)
            w = _ncc(gB[max(0, y - tol - half):y + tol + half + 1, max(0, x - tol - half):x + tol + half + 1], tB0)
            if w.size:
                yy, xx = np.unravel_index(int(np.argmax(w)), w.shape)
                bpts.append((max(0, x - tol - half) + xx, max(0, y - tol - half) + yy))
        tB = _learn(gB, bpts, half, refine=0)
    else:
        tB = _synthetic(half, px_per_mm, hole_mm, ring_mm, dark_centre=False)
    rB = _ncc(gB, tB)

    md = max(3, int(0.5 * px_per_mm))
    dil = cv2.dilate(rF, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * md + 1, 2 * md + 1)))
    ys, xs = np.nonzero((rF >= dil) & (rF >= min_front))
    out = []
    for x, y in zip(xs.tolist(), ys.tolist()):
        w = rB[max(0, y - tol):y + tol + 1, max(0, x - tol):x + tol + 1]
        if not w.size:
            continue
        by, bx = np.unravel_index(int(np.argmax(w)), w.shape)
        sb, sf = float(w[by, bx]), float(rF[y, x])
        if sb < min_back:
            continue
        conf = "high" if sf >= 0.7 and sb >= 0.55 else "medium" if sf >= 0.62 and sb >= 0.45 else "low"
        out.append({"x": x, "y": y, "bx": max(0, x - tol) + int(bx), "by": max(0, y - tol) + int(by),
                    "front": round(sf, 2), "back": round(sb, 2), "confidence": conf})
    out.sort(key=lambda c: -(c["front"] + c["back"]))
    return {"candidates": out[:300], "learned_from": len(known) if learned else 0}


@router.post("/api/auto-via")
async def auto_via(front: UploadFile = File(...), back: UploadFile = File(...), meta: str = Form(...)):
    try:
        m = json.loads(meta)
        pxmm = float(m["pxPerMm"])
        if not (1 <= pxmm <= 400):
            raise ValueError("bad pxPerMm")
        fb, bb = await front.read(30 << 20), await back.read(30 << 20)

        def run():
            F = cv2.imdecode(np.frombuffer(fb, np.uint8), cv2.IMREAD_COLOR)
            B = cv2.imdecode(np.frombuffer(bb, np.uint8), cv2.IMREAD_COLOR)
            if F is None or B is None or F.shape != B.shape or max(F.shape[:2]) > 4200:
                raise ValueError("front/back must be the same size (≤4200 px)")
            ex = np.zeros(F.shape[:2], np.uint8)
            for c in m.get("exclude", [])[:8000]:
                if c.get("poly"):
                    cv2.fillPoly(ex, [np.array(c["poly"], np.int32)], 1)
                else:
                    cv2.circle(ex, (int(c["x"]), int(c["y"])), max(1, int(c["r"])), 1, -1)
            known = [(float(k[0]), float(k[1])) for k in m.get("known", [])[:400]]
            return detect(F, B, pxmm, ex.astype(bool), known, float(m.get("tolMm", 0.45)),
                          min_front=float(m.get("minFront", 0.55)), min_back=float(m.get("minBack", 0.35)))
        return await run_in_threadpool(run)
    except (ValueError, KeyError, TypeError, cv2.error) as e:
        raise HTTPException(400, str(e)) from e
