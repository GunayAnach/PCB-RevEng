"""Build a temporary KiCad board from PCB RevEng's millimetre geometry."""
import json
import math
import re
import sys
from collections import defaultdict
from pathlib import Path

import pcbnew as k


def mm(v):
    n = float(v)
    if not math.isfinite(n) or abs(n) > 5000:
        raise ValueError('Invalid board dimensions')
    return k.FromMM(n)


def pt(x, y):
    return k.VECTOR2I(mm(x), mm(y))


MASKS = {'Green','Red','Blue','Purple','Black','White','Yellow'}
SILKS = {'White','Black','Yellow'}


def add_stackup(path, mask, silk):
    """KiCad's Python API doesn't expose the stackup, so write it into the board file."""
    txt = Path(path).read_text()
    rows = [('F.SilkS', 'Top Silk Screen', f'(color "{silk}")'), ('F.Paste', 'Top Solder Paste', ''),
            ('F.Mask', 'Top Solder Mask', f'(color "{mask}") (thickness 0.01)'), ('F.Cu', 'copper', '(thickness 0.035)'),
            ('dielectric 1', 'core', '(thickness 1.51) (material "FR4") (epsilon_r 4.5) (loss_tangent 0.02)'),
            ('B.Cu', 'copper', '(thickness 0.035)'), ('B.Mask', 'Bottom Solder Mask', f'(color "{mask}") (thickness 0.01)'),
            ('B.Paste', 'Bottom Solder Paste', ''), ('B.SilkS', 'Bottom Silk Screen', f'(color "{silk}")')]
    stack = '(stackup ' + ' '.join(f'(layer "{n}" (type "{t}") {x})' for n, t, x in rows) + \
            ' (copper_finish "ENIG") (dielectric_constraints no)) '
    if '(setup' not in txt:
        raise RuntimeError('Board file has no setup section')
    Path(path).write_text(txt.replace('(setup', '(setup ' + stack, 1))


NETS = {}


def net_of(b, name):
    """KiCad net for a PCB RevEng net name ('' = no net)."""
    name = str(name or '')[:80]
    if not name:
        return None
    if name not in NETS:
        n = k.NETINFO_ITEM(b, name)
        b.Add(n)
        NETS[name] = n
    return NETS[name]


def set_net(item, b, name):
    n = net_of(b, name)
    if n is not None:
        item.SetNet(n)


def capsule(a, z, r, steps=12):
    """Outline (mm) of a round-ended stroke segment a→z of radius r, counter-clockwise."""
    ax, ay = a; zx, zy = z
    ang = math.atan2(zy - ay, zx - ax)
    pts = []
    for cx, cy, a0 in ((zx, zy, ang - math.pi / 2), (ax, ay, ang + math.pi / 2)):
        for i in range(steps + 1):
            t = a0 + math.pi * i / steps
            pts.append((cx + r * math.cos(t), cy + r * math.sin(t)))
    return pts


def _poly(pts):
    one = k.SHAPE_POLY_SET()
    one.NewOutline()
    for x, y in pts:
        one.Append(mm(x), mm(y))
    return one


def _bool(area, other, add):
    fn = area.BooleanAdd if add else area.BooleanSubtract
    try:
        fn(other)
    except TypeError:                           # older KiCad: explicit fast mode
        fn(other, k.SHAPE_POLY_SET.PM_FAST)


def plane_area(shapes):
    """Painted plane → copper outline: strokes (round-ended) and polygons are added,
    erase strokes / polygons removed, in the order they were drawn."""
    area = k.SHAPE_POLY_SET()
    for sh in shapes:
        kind = sh[0]
        if kind in ('s', 'e'):
            r = max(0.05, float(sh[1]) / 2)
            pts = sh[2]
            segs = list(zip(pts, pts[1:])) or [(pts[0], (pts[0][0] + 1e-3, pts[0][1]))]
            piece = k.SHAPE_POLY_SET()
            for a, z in segs:
                _bool(piece, _poly(capsule(a, z, r)), True)
        elif kind in ('p', 'x') and len(sh[1]) >= 3:
            piece = _poly(sh[1])
        else:
            continue
        _bool(area, piece, kind in ('s', 'p'))
    if hasattr(area, 'Simplify'):
        try:
            area.Simplify()
        except TypeError:
            area.Simplify(k.SHAPE_POLY_SET.PM_FAST)
    return area


def add_planes(b, layers, planes):
    """Painted copper planes → one filled copper zone per outline, on the plane's net:
    a hand-painted ground / power / antenna plane exactly where it was painted."""
    for side, net, shapes in planes:
        if side not in layers or not shapes:
            continue
        area = plane_area(shapes)
        for i in range(area.OutlineCount()):
            z = k.ZONE(b)
            z.SetLayer(layers[side])
            set_net(z, b, net)
            # fill the zone's OWN outline: ZONE::SetOutline keeps the raw pointer, so a
            # Python-owned SHAPE_POLY_SET is freed under it and Save() segfaults
            zo = z.Outline()
            zo.AddOutline(area.COutline(i))
            for h in range(area.HoleCount(i)):
                zo.AddHole(area.CHole(i, h))
            z.SetZoneName(f'pen {net or "no-net"} {side}')
            z.SetMinThickness(mm(0.1))
            z.SetLocalClearance(mm(0.2))
            z.SetPadConnection(k.ZONE_CONNECTION_FULL)
            z.SetAssignedPriority(1)
            fill = k.SHAPE_POLY_SET(zo)
            if hasattr(fill, 'Fracture'):
                fill.Fracture()
            z.SetFilledPolysList(layers[side], fill)
            z.SetIsFilled(True)
            b.Add(z)


def main():
    src, dest, library = sys.argv[1:]
    d = json.loads(Path(src).read_text())
    opts = d.get('options') or {}
    mask = opts.get('mask') if opts.get('mask') in MASKS else 'Green'
    silk = opts.get('silk') if opts.get('silk') in SILKS else 'White'
    show_models = not opts.get('hideComponents')
    show_labels = not opts.get('hideLabels')
    b = k.BOARD()
    layers = {'front': k.F_Cu, 'back': k.B_Cu, **{f'inner{i}': getattr(k, f'In{i}_Cu') for i in range(1, 11)}}
    count = int(d['layerCount'])
    if count not in (1, 2, 4, 6, 8, 10, 12):
        raise ValueError('Invalid copper layer count')
    b.SetCopperLayerCount(max(2, count))
    b.GetDesignSettings().SetBoardThickness(mm(d['thickness']))
    outline = [pt(*q) for q in d['outline']]
    if not 3 <= len(outline) <= 4000:
        raise ValueError('Invalid board outline')
    for a, z in zip(outline, outline[1:] + outline[:1]):
        if a == z:
            continue
        s = k.PCB_SHAPE(b)
        s.SetShape(k.SHAPE_T_SEGMENT)
        s.SetStart(a); s.SetEnd(z); s.SetWidth(mm(.05)); s.SetLayer(k.Edge_Cuts)
        b.Add(s)
    for side, width, points, *rest in d['traces']:
        for a, z in zip(points, points[1:]):
            if a == z:
                continue
            t = k.PCB_TRACK(b)
            t.SetLayer(layers[side]); t.SetStart(pt(*a)); t.SetEnd(pt(*z)); t.SetWidth(mm(width))
            set_net(t, b, rest[0] if rest else '')
            b.Add(t)
    add_planes(b, layers, d.get('planes') or [])
    for x, y, diameter, hole, start, end, *rest in d['vias']:
        v = k.PCB_VIA(b)
        through = start == 'front' and end == 'back'
        v.SetViaType(k.VIATYPE_THROUGH if through else k.VIATYPE_BLIND_BURIED)
        v.SetLayerPair(layers[start], layers[end]); v.SetPosition(pt(x, y)); v.SetWidth(mm(diameter)); v.SetDrill(mm(hole))
        set_net(v, b, rest[0] if rest else '')
        b.Add(v)
    for side, outline in d['pours']:
        poly = k.SHAPE_POLY_SET()
        poly.NewOutline()
        for x,y in outline:
            poly.Append(mm(x), mm(y))
        shape = k.PCB_SHAPE(b)
        shape.SetShape(k.SHAPE_T_POLY); shape.SetPolyShape(poly); shape.SetFilled(True); shape.SetLayer(layers[side])
        b.Add(shape)
    for c in d['components']:
        back = c['side'] == 'back'
        side = layers[c['side']]
        anchor = pt(c['x'], c['y'])
        angle = float(c['angle'])
        ref = c['ref']
        model = c.get('model')
        if model and not (isinstance(model, list) and len(model) == 2 and all(isinstance(x, str) and re.fullmatch(r'[A-Za-z0-9_.,+\-()\[\]x ]{1,160}', x) for x in model)):
            model = None
        if model and not Path(library, model[0] + '.pretty', model[1] + '.kicad_mod').is_file():
            model = None
        if model:
            lib, name = model
            fp = k.FootprintLoad(str(Path(library) / (lib + '.pretty')), name)
            # Keep the library model and silkscreen, but align its pad centroid to our
            # editable footprint (library origins often sit on pin 1, not the centre).
            b.Add(fp)
            fp.SetPosition(anchor)
            if back:
                fp.Flip(anchor, k.FLIP_DIRECTION_LEFT_RIGHT)
            fp.SetOrientationDegrees(-angle)
            src_pads, dst_pads = defaultdict(list), defaultdict(list)
            for pad in fp.Pads():
                src_pads[pad.GetNumber()].append(pad.GetPosition())
            for num, x, y, *_ in c['pads']:
                dst_pads[num].append(pt(x,y))
            keys = src_pads.keys() & dst_pads.keys()
            if keys:
                def avg(v, axis):
                    return sum(getattr(q, axis) for q in v) / len(v)
                dx,dy = (round(sum(avg(dst_pads[n], axis)-avg(src_pads[n], axis) for n in keys)/len(keys)) for axis in ('x','y'))
                fp.Move(k.VECTOR2I(dx,dy))
            for pad in list(fp.Pads()):
                fp.Remove(pad)
        else:
            fp = k.FOOTPRINT(b)
            fp.SetLayer(side); fp.SetPosition(anchor)
            b.Add(fp)
        fp.SetReference(ref)
        fp.SetValue(str(c.get('value') or '')[:60])
        fp.Reference().SetVisible(show_labels); fp.Value().SetVisible(False)
        silk_pos = c.get('silk')
        if isinstance(silk_pos, list) and len(silk_pos) >= 4:
            # the reference where it was placed in the editor (Silkscreen labels), at its size
            sx, sy, srot, sh = (float(v) for v in silk_pos[:4])
            ref_t = fp.Reference()
            ref_t.SetPosition(pt(sx, sy))
            ref_t.SetTextAngleDegrees(srot)
            ref_t.SetTextSize(k.VECTOR2I(mm(sh), mm(sh)))
            ref_t.SetTextThickness(mm(max(0.08, sh * 0.15)))
            ref_t.SetVisible(show_labels and not (len(silk_pos) > 4 and silk_pos[4]))
            ref_t.SetLayer(k.B_SilkS if back else k.F_SilkS)
        fp.SetDNP(bool(c['dnp']))
        if c['dnp'] or not show_models:
            fp.Models().clear()
        if not show_labels:
            for item in list(fp.GraphicalItems()):
                if item.GetLayer() in (k.F_SilkS, k.B_SilkS):
                    fp.Remove(item)
        for num, x, y, w, h, shape, hole, plated, *rest in c['pads']:
            pad = k.PAD(fp)
            pad.SetNumber(num)
            pad.SetPosition(pt(x,y)); pad.SetSize(pt(w,h)); pad.SetOrientationDegrees(-angle)
            pad.SetShape({'circle':k.PAD_SHAPE_CIRCLE,'oval':k.PAD_SHAPE_OVAL}.get(shape,k.PAD_SHAPE_RECT))
            if hole:
                pad.SetAttribute(k.PAD_ATTRIB_PTH if plated else k.PAD_ATTRIB_NPTH)
                pad.SetDrillSize(pt(hole,hole)); pad.SetLayerSet(k.PAD.PTHMask() if plated else k.PAD.UnplatedHoleMask())
            else:
                pad.SetAttribute(k.PAD_ATTRIB_SMD); pad.SetLayer(side)
                pad_layers = k.LSET()
                for ly in (side,k.B_Mask if back else k.F_Mask,k.B_Paste if back else k.F_Paste):
                    pad_layers.AddLayer(ly)
                pad.SetLayerSet(pad_layers)
            fp.Add(pad)
            set_net(pad, b, rest[0] if rest else '')
    if not b.Save(dest):
        raise RuntimeError('Failed to save render board')
    add_stackup(dest, mask, silk)


if __name__ == '__main__':
    main()
