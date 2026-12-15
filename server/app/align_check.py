"""Alignment quality report: board-edge distance per region + hole residuals.
Run in the container: python -m app.align_check <front> <back>"""
import json
import sys

import cv2
import numpy as np

from . import align as A


def edge_report(F0, B0, H):
    mF, _ = A.board_mask(F0)
    mB, _ = A.board_mask(B0)
    w = cv2.warpPerspective(mB, np.array(H, float), (F0.shape[1], F0.shape[0]), flags=cv2.INTER_NEAREST)
    eF = cv2.Canny(mF, 50, 150) > 0
    eW = cv2.Canny(w, 50, 150)
    dt = cv2.distanceTransform((~eF).astype(np.uint8), cv2.DIST_L2, 5)
    ys, xs = np.nonzero(eW)
    d = dt[ys, xs]
    x0, x1 = np.percentile(xs, [0, 100]); y0, y1 = np.percentile(ys, [0, 100])
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    out = {"edge_mean_px": round(float(d.mean()), 2), "edge_p95_px": round(float(np.percentile(d, 95)), 2)}
    for name, sel in (("top-left", (xs < cx) & (ys < cy)), ("top-right", (xs >= cx) & (ys < cy)),
                      ("bottom-left", (xs < cx) & (ys >= cy)), ("bottom-right", (xs >= cx) & (ys >= cy))):
        out[name] = round(float(d[sel].mean()), 2) if sel.any() else None
    return out


if __name__ == "__main__":
    F0, B0 = A._load(sys.argv[1]), A._load(sys.argv[2])
    res = A.align_images(F0, B0)
    print(json.dumps({"method": res["method"], "h_refined": res["h_refined"], "holes": res["holes"],
                      "hole_rms_px": res["hole_rms_px"], **({"icp": res["icp"]} if "icp" in res else {}),
                      "edges": edge_report(F0, B0, res["H"])}, indent=1))
