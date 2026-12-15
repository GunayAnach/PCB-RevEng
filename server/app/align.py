"""Front/back photo alignment (OpenCV).

Returns a 3x3 homography H mapping BACK-photo pixels -> FRONT-photo pixels
(back photo shown as seen through the board, i.e. mirrored).

Pipeline
1. Board mask per photo (solder-mask colour vs background, largest blob).
2. Mirror the back mask, then brute-force rotation (1 deg steps) with
   centroid/area-matched scale, scoring IoU.
3. Refine with ECC (homography) on blurred masks -> outline fit.
4. Optional fine-tune on drilled holes/vias seen on both sides: Hough circles,
   nearest-neighbour matching under the current H, RANSAC homography. Only
   accepted if it does not degrade the outline IoU.
"""
from __future__ import annotations

import math

import cv2
import numpy as np

WORK = 1000  # long side for mask work


def _load(path):
    img = cv2.imread(str(path), cv2.IMREAD_COLOR)  # applies EXIF orientation
    if img is None:
        raise ValueError(f"cannot read {path}")
    return img


def board_mask(img):
    """Largest solder-mask-coloured blob, filled. Works for green/blue/red/black masks
    on a low-saturation background by picking the dominant saturated hue."""
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    h, s = hsv[..., 0].astype(int), hsv[..., 1]
    # background statistics from a border band (board is assumed not to touch the frame edge)
    bw = max(8, img.shape[0] // 25)
    border = np.r_[s[:bw].ravel(), s[-bw:].ravel(), s[:, :bw].ravel(), s[:, -bw:].ravel()]
    s_thr = max(45.0, float(np.percentile(border, 97)) + 15)
    sat = s > s_thr
    hue = h[sat]
    if hue.size:
        hist = np.bincount(hue, minlength=180).astype(float)
        hist = np.convolve(np.r_[hist[-10:], hist, hist[:10]], np.ones(9) / 9, "same")[10:-10]
        h0 = int(np.argmax(hist))
        d = np.abs(((h - h0 + 90) % 180) - 90)
        m = (sat & (d < 25)).astype(np.uint8) * 255
    else:
        m = sat.astype(np.uint8) * 255
    k = max(3, img.shape[1] // 150) | 1
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k * 3, k * 3)))
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    cnts, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not cnts:
        raise ValueError("no board found in photo")
    c = max(cnts, key=cv2.contourArea)
    out = np.zeros_like(m)
    cv2.drawContours(out, [c], -1, 255, cv2.FILLED)
    return out, c


def _iou(a, b):
    a = a > 127
    b = b > 127
    u = np.logical_or(a, b).sum()
    return float(np.logical_and(a, b).sum() / u) if u else 0.0


def _sim(angle_deg, scale, c_from, c_to):
    a = math.radians(angle_deg)
    ca, sa = scale * math.cos(a), scale * math.sin(a)
    M = np.array([[ca, -sa, 0], [sa, ca, 0], [0, 0, 1]], float)
    M[0, 2] = c_to[0] - (ca * c_from[0] - sa * c_from[1])
    M[1, 2] = c_to[1] - (sa * c_from[0] + ca * c_from[1])
    return M


def _centroid(m):
    mo = cv2.moments(m, binaryImage=True)
    return np.array([mo["m10"] / mo["m00"], mo["m01"] / mo["m00"]]), mo["m00"]


def _holes(img, mask):
    """Round drilled features (pads/vias/holes) inside the board."""
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    g = cv2.medianBlur(g, 5)
    r_min = max(3, img.shape[1] // 250)
    r_max = max(r_min + 2, img.shape[1] // 45)
    c = cv2.HoughCircles(g, cv2.HOUGH_GRADIENT, dp=1.2, minDist=r_min * 3, param1=120, param2=22,
                         minRadius=r_min, maxRadius=r_max)
    if c is None:
        return np.zeros((0, 3))
    c = c[0]
    inside = [p for p in c if 0 <= int(p[1]) < mask.shape[0] and 0 <= int(p[0]) < mask.shape[1] and mask[int(p[1]), int(p[0])]]
    return np.array(inside).reshape(-1, 3)


def _apply(H, pts):
    p = np.c_[pts, np.ones(len(pts))] @ H.T
    return p[:, :2] / p[:, 2:3]


def _refine_ecc(mF, mB, H):
    try:
        a = cv2.GaussianBlur(mF.astype(np.float32) / 255, (0, 0), 4)
        b = cv2.GaussianBlur(mB.astype(np.float32) / 255, (0, 0), 4)
        crit = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 200, 1e-6)
        _, Hm = cv2.findTransformECC(a, b, np.linalg.inv(H).astype(np.float32), cv2.MOTION_HOMOGRAPHY, crit, None, 5)
        Hr = np.linalg.inv(Hm.astype(float))
        return Hr / Hr[2, 2]
    except (cv2.error, np.linalg.LinAlgError):
        return H


def _warp_iou(mB, H, mF):
    return _iou(cv2.warpPerspective(mB, H, (mF.shape[1], mF.shape[0]), flags=cv2.INTER_NEAREST), mF)


def _hole_pairs(H, hB, hF, tol):
    if not len(hB) or not len(hF):
        return []
    pB = _apply(H, hB[:, :2])
    pairs = []
    for i, p in enumerate(pB):
        d = np.hypot(*(hF[:, :2] - p).T)
        j = int(np.argmin(d))
        if d[j] < tol:
            pairs.append((hB[i, :2], hF[j, :2], float(d[j])))
    return pairs


def decode(data: bytes):
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("cannot decode image")
    return img


def align(front_path, back_path, mirror=True):
    return align_images(_load(front_path), _load(back_path), mirror)


def _affine_from_h(H, mask, scale_from):
    """Best affine approximation of homography H over the board area (mask in WORK px of the
    source image, H in full-res px). Returns 2x3."""
    ys, xs = np.nonzero(mask[::8, ::8])
    pts = np.c_[xs * 8, ys * 8].astype(float) / scale_from
    if len(pts) < 10:
        return H[:2]
    dst = _apply(H, pts)
    A, _ = cv2.estimateAffine2D(pts.astype(np.float32), dst.astype(np.float32), method=cv2.LMEDS)
    return A if A is not None else H[:2]


def _local_hole_refine(F0, B0m, A, mask_full_b, r_scale):
    """Refine affine A (mirrored-back px -> front px, full res) by locating each round
    hole of the back locally in the front image. Returns (A_new, n_inliers, rms) or None."""
    gF = cv2.medianBlur(cv2.cvtColor(F0, cv2.COLOR_BGR2GRAY), 5)
    gB = cv2.medianBlur(cv2.cvtColor(B0m, cv2.COLOR_BGR2GRAY), 5)
    span = max(F0.shape[:2])
    r_min, r_max = max(4, span // 250), max(8, span // 40)
    cb = cv2.HoughCircles(gB, cv2.HOUGH_GRADIENT, dp=1.2, minDist=r_min * 3, param1=120, param2=24,
                          minRadius=r_min, maxRadius=r_max)
    if cb is None:
        return None
    cb = [c for c in cb[0] if mask_full_b[int(min(c[1], mask_full_b.shape[0] - 1)), int(min(c[0], mask_full_b.shape[1] - 1))]]
    win = max(20, span // 40)
    src, dst = [], []
    for x, y, r in cb:
        px, py = A[0, 0] * x + A[0, 1] * y + A[0, 2], A[1, 0] * x + A[1, 1] * y + A[1, 2]
        rr = r * r_scale
        x0, y0 = int(px - win), int(py - win)
        if x0 < 0 or y0 < 0 or x0 + 2 * win >= gF.shape[1] or y0 + 2 * win >= gF.shape[0]:
            continue
        crop = gF[y0:y0 + 2 * win, x0:x0 + 2 * win]
        cf = cv2.HoughCircles(crop, cv2.HOUGH_GRADIENT, dp=1.2, minDist=win, param1=120, param2=18,
                              minRadius=max(3, int(rr * 0.7)), maxRadius=int(rr * 1.4) + 2)
        if cf is None:
            continue
        cf = cf[0]
        d = np.hypot(cf[:, 0] + x0 - px, cf[:, 1] + y0 - py)
        j = int(np.argmin(d))
        if d[j] < win * 0.8:
            src.append((x, y)); dst.append((cf[j, 0] + x0, cf[j, 1] + y0))
    if len(src) < 5:
        return None
    src, dst = np.float32(src), np.float32(dst)
    An, inl = cv2.estimateAffine2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=max(2.0, span / 800))
    if An is None or int(inl.sum()) < 5:
        return None
    m = inl.ravel().astype(bool)
    res = (src[m] @ An[:, :2].T + An[:, 2]) - dst[m]
    Hn = None
    if m.sum() >= 6:   # perspective-correct fit on the same inliers (phone photos are rarely square-on)
        Hn, hin = cv2.findHomography(src[m], dst[m], cv2.RANSAC, max(2.0, span / 800))
        if Hn is not None:
            Hn = Hn / Hn[2, 2]
            hres = _apply(Hn, src[m]) - dst[m]
            if np.sqrt((hres ** 2).sum(1).mean()) > np.sqrt((res ** 2).sum(1).mean()):
                Hn = None
    return An, int(m.sum()), float(np.sqrt((res ** 2).sum(1).mean())), Hn


def align_images(F0, B0, mirror=True):
    """mirror=True (default): the back photo is a view from behind, so it must be mirrored
    to overlay the front. Pass mirror="auto" to also try unmirrored.
    H / affine map BACK image px -> FRONT image px (both in the images as given)."""
    sf = WORK / max(F0.shape[:2])
    sb = WORK / max(B0.shape[:2])
    F = cv2.resize(F0, None, fx=sf, fy=sf, interpolation=cv2.INTER_AREA)
    B = cv2.resize(B0, None, fx=sb, fy=sb, interpolation=cv2.INTER_AREA)
    mF, _ = board_mask(F)
    mB_raw, cB_raw = board_mask(B)
    cF, aF = _centroid(mF)
    hF = _holes(F, mF)
    tol = WORK / 70

    mirrors = [True, False] if mirror == "auto" else [mirror in (True, "true", "1", 1)]
    cands = []
    for mir in mirrors:
        mB = cv2.flip(mB_raw, 1) if mir else mB_raw
        Bm = cv2.flip(B, 1) if mir else B
        hB = _holes(Bm, mB)
        cB, aB = _centroid(mB)
        scale = math.sqrt(aF / aB)
        q = 0.25
        mFq = cv2.resize(mF, None, fx=q, fy=q, interpolation=cv2.INTER_NEAREST)
        mBq = cv2.resize(mB, None, fx=q, fy=q, interpolation=cv2.INTER_NEAREST)
        angs = np.arange(0, 360, 2)
        curve = np.array([_warp_iou(mBq, _sim(a, scale, cB * q, cF * q), mFq) for a in angs])
        n = len(curve)
        peaks = [i for i in range(n) if curve[i] >= curve[i - 1] and curve[i] >= curve[(i + 1) % n]]
        peaks = sorted(peaks, key=lambda i: -curve[i])[:6]
        peaks = [i for i in peaks if curve[i] >= 0.6 * curve.max()]
        for i in peaks:
            H = _refine_ecc(mF, mB, _sim(float(angs[i]), scale, cB, cF))
            iou = _warp_iou(mB, H, mF)
            pairs = _hole_pairs(H, hB, hF, tol)
            cands.append({"mir": mir, "H": H, "iou": iou, "pairs": pairs, "mB": mB, "hB": hB,
                          "angle": float(angs[i])})
    # rank: hole agreement first (outline alone is ambiguous on symmetric boards), then IoU
    for c in cands:
        c["score"] = len(c["pairs"]) / max(1, len(c["hB"])) + c["iou"]
    best = max(cands, key=lambda c: c["score"])
    H, iou, mir, mB, hB = best["H"], best["iou"], best["mir"], best["mB"], best["hB"]
    method = "outline-homography"

    # Fine-tune on matched holes (iterate: re-match under the improved H)
    holes_matched = 0
    for _ in range(3):
        pairs = _hole_pairs(H, hB, hF, tol)
        if len(pairs) < 6:
            break
        src = np.float32([p[0] for p in pairs])
        dst = np.float32([p[1] for p in pairs])
        Hh, inl = cv2.findHomography(src, dst, cv2.RANSAC, 3.0)
        if Hh is None or int(inl.sum()) < 6:
            break
        Hh = Hh / Hh[2, 2]
        iou2 = _warp_iou(mB, Hh, mF)
        if iou2 < iou - 0.02:
            break
        H, iou, method, holes_matched = Hh, iou2, "holes-homography", int(inl.sum())

    Sf_inv = np.diag([1 / sf, 1 / sf, 1])
    Sb = np.diag([sb, sb, 1])
    Fl = np.array([[-1, 0, B.shape[1] - 1], [0, 1, 0], [0, 0, 1]], float) if mir else np.eye(3)
    H_full = Sf_inv @ H @ Fl @ Sb
    H_full /= H_full[2, 2]

    rect = cv2.minAreaRect(cB_raw.astype(np.float32))
    quad = (cv2.boxPoints(rect) / sb).tolist()
    A = _affine_from_h(H_full, mB_raw, sb)
    A3 = np.vstack([A, [0, 0, 1]])
    mFull = cv2.resize(mF, (F0.shape[1], F0.shape[0]), interpolation=cv2.INTER_NEAREST)
    mBfull = cv2.resize(mB_raw, (B0.shape[1], B0.shape[0]), interpolation=cv2.INTER_NEAREST)
    iou_aff = _iou(cv2.warpPerspective(mBfull, A3, (F0.shape[1], F0.shape[0]), flags=cv2.INTER_NEAREST), mFull)

    # Local hole refinement in full resolution (work in mirrored-back coordinates)
    hole_rms = None
    h_refined = False
    if mir:
        W = B0.shape[1]
        Fl3 = np.array([[-1, 0, W - 1], [0, 1, 0], [0, 0, 1]], float)
        B0m, mBm = cv2.flip(B0, 1), cv2.flip(mBfull, 1)
    else:
        Fl3 = np.eye(3); B0m, mBm = B0, mBfull
    Am = (A3 @ Fl3)[:2]                     # mirrored-back px -> front px
    r_scale = math.sqrt(abs(np.linalg.det(Am[:, :2])))
    for _ in range(2):
        ref = _local_hole_refine(F0, B0m, Am, mBm, r_scale)
        if not ref:
            break
        An, n_in, rms, Hn = ref
        An3 = np.vstack([An, [0, 0, 1]])
        if Hn is not None:
            H_full = Hn @ Fl3
            H_full = H_full / H_full[2, 2]
            h_refined = True
        iou_n = _iou(cv2.warpPerspective(mBfull, An3 @ Fl3, (F0.shape[1], F0.shape[0]), flags=cv2.INTER_NEAREST), mFull)
        if iou_n < iou_aff - 0.02:
            break
        Am, A, iou_aff, hole_rms, holes_matched = An, (An3 @ Fl3)[:2], iou_n, rms, n_in
        method = "holes-affine"
    return {
        "affine": A.tolist(), "iou_affine": round(iou_aff, 4),
        "hole_rms_px": None if hole_rms is None else round(hole_rms, 2),
        "h_refined": h_refined,
        "H": H_full.tolist(), "mirror": bool(mir), "iou": round(iou, 4), "method": method,
        "holes": {"front": int(len(hF)), "back": int(len(hB)), "matched": holes_matched,
                  "candidate_pairs": len(best["pairs"])},
        "candidates": [{"angle": c["angle"], "mirror": c["mir"], "iou": round(c["iou"], 3),
                        "hole_pairs": len(c["pairs"])} for c in cands],
        "back_quad": quad,
        "front_size": [F0.shape[1], F0.shape[0]], "back_size": [B0.shape[1], B0.shape[0]],
    }


def render_overlay(front_path, back_path, H, out_path, alpha=0.5):
    F, B = _load(front_path), _load(back_path)
    w = cv2.warpPerspective(B, np.array(H, float), (F.shape[1], F.shape[0]))
    cv2.imwrite(str(out_path), cv2.addWeighted(F, 1 - alpha, w, alpha, 0))
