# PCB RevEng — HouseControl fork

Upstream: https://github.com/gamerpaddy/PCB-RevEng (remote `upstream`, author's terms: free use, "don't be an a-hole"). Our work: branch `housecontrol`.
Goal: modify/upgrade cheap boards (e.g. add a reed switch to the HC-ZVS1 siren) — trace the as-built board from photos, keep a live schematic, and keep an editable board view for rework traces and added parts. Not for re-manufacturing.

## Run (Studio)
`./run.sh` → https://192.168.2.170:8443/ (accept the self-signed cert once) or http://192.168.2.170:8780/.
HTTP and HTTPS run in one process (`server/app/serve.py`) so live rooms are shared. `./` and `server/app/` are live-mounted: JS/HTML edits apply on browser reload; server edits need `docker restart pcb-reveng`.
AI: Options → Experimental → AI, provider "local", base URL pre-filled to `<origin>/ai/v1` (relay → Hermes; keys never in the browser).

## Our additions (kept in separate files where possible)
| File | What |
|---|---|
| `server/` | FastAPI: serves the app, `/ai/v1` relay to Hermes, `/api/align` (OpenCV auto-align), `/api/warp` (bake perspective) |
| `js/hc-autoalign.js` | **Auto** (auto-align back→front), **Cycle** (animated transparency / virtual X-ray), Align tool upgraded to a **perspective (homography) landmark align** with PCB-Tracer-style quality warnings, AI defaults |
| `js/hc-mod.js` | **Mod** layer (Shift+M): tag added parts/wires; view All / As-built / Mods; export variant As-built vs Modified; Mod change list |
| `js/hc-live.js` + `server/app/live.py` | **Studio rooms** for upstream multiplayer (WebSocket relay, no invite codes, host auto-promotion) and the **AI editor**: `POST /api/live/<room>/cmd {ops,note}` runs ops in the host page with the app's own functions — magenta "Hermes AI" cursor, chat line, one undo step per command |
| `tools/hclive.py` | CLI for the AI editor (`rooms`, `summary`, `op`, `ops`, `say`) |
| `tools/sync-upstream.sh` | upstream/main → origin/main → merge into `housecontrol`, push; stops on conflict |
| `index.html` | `<script>` lines for the `hc-*.js` files |
| `Dockerfile`, `compose.yaml`, `run.sh`, `.dockerignore` | container |

Verified on HC-ZVS1 photos: Auto = outline + hole fit (≈1 px at the centre, ≈10 px at far corners on phone photos); 4-landmark Align = perspective-correct, vias single across the whole board.

## PCB Tracer (pcbtracer.com v4.75) feature map → our status
Researched from the live app (menus, shortcut list, in-app help strings) and its site. Closed source: features are re-implemented, no code copied.
Note: PCB Tracer stores AI API keys in plain browser storage ("accessible via DevTools") — our relay avoids that.

| PCB Tracer feature | PCB RevEng (upstream) | Fork status / plan |
|---|---|---|
| Load top / bottom photo | ✅ layers (front/back/inner/X-ray), drag-drop, tiling for huge scans | — |
| Landmark alignment (≥4 pairs, homography, clustering/collinear warnings) | ⚠️ 4-point **affine** | ✅ homography + warnings + bake (`hc-autoalign.js`) |
| Transform images (nudge, scale, rotate, slant, keystone), lock images, PCB dimensions | ✅ rotate, align, deskew (keystone), resize XY, calibrate, lock | — |
| Transparency slider + **Cycle** (auto X-ray) | ✅ per-layer opacity, X-ray, split view | ✅ Cycle added |
| Auto alignment | ❌ (PCB Tracer also manual) | ✅ Auto (OpenCV) |
| Perspective: top/bottom view, rotate 90° | ✅ Flip/Mirror view | check rotate-90 view |
| Layers: vias, traces/pads/components/test points per side, power, ground, connections | ✅ traces/vias/labels hide, components per side | P2: test points + per-type layer toggles |
| Trace tool with snap, 45/90° constrain, undo last point | ✅ snap to pads/vias/traces, corner handles, cut | — |
| Via / pad tools; Linear, 2-sided, 4-sided pad/via arrays | ✅ via/PTH; pads come from footprints (DIP/SOIC/QFN…) | — (footprints cover it) |
| Component library (60 types, data-rich properties) + designators | ✅ footprint picker, KiCad footprint search, ref/value/part | — |
| Connect component pins to vias/pads (K) | ✅ pins are part of the footprint | — |
| Power & ground buses (multiple named rails) | ⚠️ nets named VCC/GND | P2: power/ground symbol tool + bus manager |
| Test points with measurement notes | ⚠️ notes | P2: test-point object with expected/measured values |
| Net highlight (backtick), double-click selects whole net, Find, view capture X+0-9 | ✅ net highlight/select, find; ? view capture | P3: view bookmarks |
| Hover info (pin, net, properties) | ✅ inspector | — |
| Copy/paste, group, align objects, change size/colour, tool sizes/colours | ✅ mostly | — |
| Project notes / TODO spreadsheet | ⚠️ notes | P3 |
| Autosave + restore from history | ✅ autosave (OPFS) + undo timeline | P2: server-side project save (Studio) |
| BOM export (JSON/PDF) | ✅ BOM CSV | — |
| **Live schematic** | ✅ Schematic tab (F2) from the same data, editable, wires/labels | — |
| KiCad `.kicad_sch` export | ✅ (+ netlist, Gerber, EasyEDA, Eagle, GenCAD) | — |
| Check for errors (single-node nets, shorts) | ✅ Nets → Check | — |
| Two-point measurement / expected DMM reading (MNA) | ⚠️ distance measure only | P3: expected resistance between nodes |
| AI: datasheet PDF → IC pins/properties | ⚠️ AI pinout finder (text) | P2: PDF upload via relay |
| AI: component identification (markings + photo) → report | ❌ | P2: photo crop + markings via relay (vision verified through Hermes) |
| AI: netlist with logical net names | ⚠️ AI schematic arrange | P2: net naming suggestions (review/approve) |
| AI: explain circuit / troubleshoot (symptoms + measurements) | ❌ | P3 |
| AI: SVG schematic | n/a (live schematic is better) | — |
| Mod / rework layer (our goal, not in PCB Tracer) | ❌ | **P1**: mark parts/traces as "mod" (added reed switch, bodge wires); export as-built vs modified |

Priorities agreed with the user: (1) exact mirrored via alignment with transparency — done; (2) live schematic while tracing — upstream has it; (3) editable board view for rework/additions — P1 mod layer next.

## Live rooms + AI editor
Open the app, **Live** → *Studio room* → room `bench` → Join (rejoins automatically after reload). First page in = host.
Other devices (Windows bench PC, MacBook) join the same room name. Hermes edits with:
`tools/hclive.py summary --room bench` then `tools/hclive.py ops plan.json --room bench`.
Ops: `summary`, `footprints {q}`, `add_component {fpId,fpParams,ref?,value,x,y|near:{ref,dx_mm,dy_mm},side,rot,mod}`,
`set {ref,value,part,newRef,rot,x,y,side,mod,pinNames,bom}`, `delete {ref|trace|via|note}`, `connect {pins:["R1.2","U1.VCC"],net?}`,
`rename_net {from,to}`, `add_trace {from,to,points?,side?,net?,mod}`, `add_via {x,y,net?,pth?,mod}`, `note {ref|x,y,text}`, `chat {text}`, `point {ref|pin|x,y}`.
No authentication: anyone on the LAN who can open the app can also drive a room — keep it on the home LAN.
