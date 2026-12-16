# KiCad interoperability — design

Goal: a PCB RevEng project and a KiCad project describe the same design, so you can move
between Schematic, Board View and 3D here and in KiCad without losing anything. This follows
the KiCad workflow from the UPC DEE quick guide (https://digsys.upc.edu/csd/units/KiCad/KiCad.html):
keep symbols, footprints and 3D models in fixed libraries, start from a template, keep the
schematic, PCB and 3D view synchronised, and keep ERC at zero errors.

## One model, three views

| PCB RevEng | KiCad file | Notes |
|---|---|---|
| `State.components` (ref, value, footprint, x/y/rot/side) | `.kicad_pcb` footprints and `.kicad_sch` symbols | One component is both a symbol and a footprint, linked by reference (KiCad links by UUID; we store `kicadUuid` on import and keep it) |
| `c.kicad` (`Lib:Footprint`) | footprint `lib_id` | Required for a 3D body. The 3D tab already loads the library footprint and its model |
| pin `netId`, `State.nets` | `(net …)` in the PCB, labels and wires in the schematic | Net names round-trip. Auto names (`N$…`) export as KiCad auto nets |
| `schX/schY/schRot/schFlipH/V`, `schManual` | symbol `(at x y rot)` and `(mirror …)` | Schematic mm map 1:1 to KiCad mm with a 1.27 mm grid |
| `State.schWires`, `schLabels` | `(wire …)`, `(junction …)`, `(label …)` | PCB-derived overlay wires export only after they are made editable |
| traces, vias, pours, outline | `(segment …)`, `(via …)`, `(zone …)`, `Edge.Cuts` | Board-unit px ÷ `pxPerMm` = mm. Already used by the 3D builder |
| photo layers | not in KiCad | Stored beside the project as `pcbreveng/` side data, so KiCad ignores it |

## Libraries

- Use the KiCad global symbol, footprint and 3D libraries from the KiCad 10 container. Project-only
  parts go into one project library (`<project>.kicad_sym`, `<project>.pretty`), as in the guide.
- Assigning a footprint picks a real `Lib:Name`; the pin map is checked by pad number. That is what
  gives the 3D tab its part bodies and makes the BOM match KiCad's.
- IC pin names come from the KiCad symbol when one exists. Until then the schematic shows inferred
  roles (`GND?`, `VCC?`, `IO`, `NC`) in a different colour; they are hints, not data.

## Import (to build later)

1. Upload a zipped KiCad project folder: `.kicad_pro`, `.kicad_sch` (including sub-sheets), `.kicad_pcb`,
   project libraries and `fp-lib-table`/`sym-lib-table`.
2. The KiCad container parses it with `pcbnew` for the board and `kicad-cli sch export netlist` plus the
   s-expression for the schematic, then returns this project's JSON. Keep KiCad UUIDs.
3. Hierarchical sheets become schematic pages. Text, graphics and rules we don't edit are kept untouched
   and written back unchanged.

## Export

- Write `.kicad_sch` and `.kicad_pcb` from the same model (the 3D builder `tools/board-preview-build.py`
  is the start of the board writer). Run `kicad-cli sch erc` and `pcb drc` on the result and show the reports.
- Round-trip test: import → export → import must give the same components, nets and positions.

## Rules for new features

- Store anything KiCad has in KiCad's units and terms: mm, degrees, layer names `F.Cu`/`B.Cu`, `Lib:Name`.
- Never keep information only in a view. A schematic-only layout choice is stored on the component
  (`schX`, `schRot` …); a board-only property is stored on the footprint.
