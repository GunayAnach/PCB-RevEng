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
    for side, width, points in d['traces']:
        for a, z in zip(points, points[1:]):
            if a == z:
                continue
            t = k.PCB_TRACK(b)
            t.SetLayer(layers[side]); t.SetStart(pt(*a)); t.SetEnd(pt(*z)); t.SetWidth(mm(width))
            b.Add(t)
    for x, y, diameter, hole, start, end in d['vias']:
        v = k.PCB_VIA(b)
        through = start == 'front' and end == 'back'
        v.SetViaType(k.VIATYPE_THROUGH if through else k.VIATYPE_BLIND_BURIED)
        v.SetLayerPair(layers[start], layers[end]); v.SetPosition(pt(x, y)); v.SetWidth(mm(diameter)); v.SetDrill(mm(hole))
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
        fp.SetDNP(bool(c['dnp']))
        if c['dnp'] or not show_models:
            fp.Models().clear()
        if not show_labels:
            for item in list(fp.GraphicalItems()):
                if item.GetLayer() in (k.F_SilkS, k.B_SilkS):
                    fp.Remove(item)
        for num, x, y, w, h, shape, hole, plated in c['pads']:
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
    if not b.Save(dest):
        raise RuntimeError('Failed to save render board')
    add_stackup(dest, mask, silk)


if __name__ == '__main__':
    main()
