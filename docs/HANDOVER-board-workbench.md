# Board Workbench: handover (laptop session -> Studio / WorkBenchy session)

Written 2026-12-21 by the Hermes session on the Windows laptop. Read this first, then `D:\OneDrive\Schematics\Laptops\AGENTS.md`
(on the Studio: `/Volumes/AI-Models/OneDrive/Schematics/Laptops/AGENTS.md`).
Items marked **(unverified)** were not confirmed by a measurement or a clean check; treat them as leads.

## 1. What the user wants (goal)
A repair + diagnostic workbench for laptop motherboards, run on the Studio, used from any browser on the LAN.
- Hermes is the agent. **No API keys anywhere in the app**; the app only exposes tools (MCP over HTTP) and Hermes calls them.
- Hermes opens the boardview **beside the chat** and walks the repair: highlight pin/part, show red/black probe points,
  zoom, log readings. (Today this is done by clicking in FlexBV via computer_use: slow and fragile.)
- Works for boards with a boardview, with a schematic, with both, or with **neither (photo only)**.
- **Search across all donor boards** by designator, marking, MPN, package, net. Example that started it: find a donor with a `5AG1x`
  (GMT G517G1T11U, SOT-23-5 USB load switch). Marking search must tolerate lot-code wildcards (`5AG1?`) and look-alike chars (1/7, 0/O).
- **Per-board data lives in that board's folder** (plain files, OneDrive-backed). No central database as source of truth.
  A search index may exist but must be a disposable cache rebuilt from the folders.
- Cross-repair recall: structured repair notes per board + Hermes memory (Studio has the `holographic` provider active; the
  laptop Hermes has none). Not commercial. Source can be copied freely from wrench-board / hermes-wrenchboard / WorkBenchy.
- User style: experienced repair tech; one measurement at a time; ask for readings in plain chat text (never the clarify tool,
  it is not read aloud); subtract meter lead-short 0.25 ohm; never state a net/rail name without confirming it.

## 2. Environment
| | Laptop (Windows 11) | Studio (Mac Studio, M-series, 32 GB) |
|---|---|---|
| Hermes | v1.0.7, built-in memory only (2.2 KB limit), no provider | v1.0.7, memory provider `holographic` active |
| Schematics | `D:\OneDrive\Schematics` (107 laptop folders, 84 Macbook folders) | `/Volumes/AI-Models/OneDrive/Schematics` (OneDrive copy; Laptops had 101 folders on 2026-12-21, so sync was incomplete **(unverified why)**) |
| FlexBV | `D:\OneDrive\Schematics\FlexBV R1499\flexbv.exe` (Windows only) | not installed |
| Access | - | `ssh studio` (192.168.2.170, user `user`, key `id_ed25519_hermes_mac`); Hermes Desktop saved connection "Studio" = https://hermes.housecontrol.au |
| Other | Python for tools: uv venv at `C:\Users\G\AppData\Local\hermes\cache\scratch\pv` (opencv-headless, pillow, numpy) | Docker via Colima, Ollama + llama.cpp running, firewall off, 336 GB free on /Volumes/AI-Models (internal disk 90% full) |
| Ports in use on Studio | | 8443/8780 pcb-reveng, 8642/9119 Hermes, 11434 Ollama, 57917 llama-server. Pick e.g. 8800 for the workbench. |

Studio Hermes binary: `~/.hermes/hermes-agent/.hermes/bin/hermes`; `uv` at `~/.hermes/bin/uv`; system python3 is the macOS stub, use Hermes' python/uv.

## 3. WorkBenchy fork already on the Studio (important: avoid rebuilding it)
Checkout: `~/.hermes/tools/pcb-reveng-checkout` (branch `housecontrol`), container `pcb-reveng`, https://192.168.2.170:8443 or http://192.168.2.170:8780.
Read its `FORK.md`. Relevant existing features:
- Photo workbench: top/bottom photos, huge-scan tiling, **homography landmark align + OpenCV auto-align (`/api/align`, `/api/warp`)**, Cycle/X-ray.
- Draw parts (footprint picker incl. KiCad footprints), vias, traces; live schematic; nets; **exports KiCad, netlist, Gerber, EasyEDA, Eagle and GenCAD**
  (FlexBV opens `.cad`/GenCAD; I already parsed GenCAD `.cad` boardviews on the laptop, so that route is proven for reading).
- **AI editor for Hermes**: `tools/hclive.py` (`rooms`, `summary`, `op`, `ops`, `say`) drives the open page via `POST /api/live/<room>/cmd`.
- Mod/rework layer, `/ai/v1` relay to Hermes (keys never in the browser). Planned P2: server-side project save, test points with values.
Open question: its project JSON format and whether a "components only, rough boxes" mode is practical. It models copper in detail,
which is more than needed for pull-a-donor-part use. Decide: use it as the photo canvas and export GenCAD, or keep our lighter
`photoboard.py` sidecar for rough parts. Probably both: our sidecar for quick rough boxes, WorkBenchy when a board is worth tracing.

## 4. What was built on the laptop (files, all under `D:\OneDrive\Schematics`)
- `_tools\partsdb\photoboard.py`: `init | build | add`. Builds a FlexBV photo-only board from two scans + a sidecar JSON.
  Docstring has the data model. Parts are stored in **full-resolution scan pixels** with `side` = `cpu|rev`, so they survive layout changes.
- `Laptops\MSI Pulse 15 B13V MS-15851 GN21-X6-A1\`
  - `MS-15851.photoboard.json` sidecar (layout + part U11), `MS-15851.brd`, `MS-15851.transforms.json`, `MS-15851-cpu-side.jpg`,
    `MS-15851-reverse-side.jpg`, `MS-15851_brd.sqlite3` (FlexBV image assignment), `photos_5mp/`, original scans `1.jpg` (reverse) and `2.jpg` (CPU), 15-16k x 28k px.
  - `_wb\repairs\2026-12-20-no-hdmi-no-usbc.md`: first repair note (format template).
- `Laptops\AGENTS.md`: standing rules (FlexBV procedure, donors, photo-board default layout).
- Skill on the laptop only: `flexbv-interactive-troubleshooting` + `references/photo-only-boards.md` (copy those ideas into the Studio Hermes' skills when ready).

### Default photo-board layout (user's standing rule)
FlexBV butterfly, stacked. LOWER panel = CPU side = `.brd` layer 1, keyboard-connector end at the bottom. UPPER panel = reverse side = layer 2, mirrored so it lines up.
Whole board rotated 90 deg CW; CPU image then +180; reverse image flipped horizontally. In the sidecar: `rotate=cw, cpu_extra_rot180=true, rev_flip_h=true`.

### FlexBV facts learned (verified unless marked)
- `.brd` is the plain Test_Link text format: `BRDOUT: n W H` + outline, `NETS`, `PARTS` (`ref x1 y1 x2 y2 first_pin_index side`), `PINS` (`x y net_index side`), `NAILS`. Units are arbitrary here (we use 5 per 5MP pixel, **uncalibrated**). Layer 1 is the primary (lower) butterfly panel.
- Photos attach via `<board>_brd.sqlite3` table `nvpairs` (`topsideimage`, `bottomsideimage`, offsets/scales/opacity). Top slot shows in the upper panel, bottom slot in the lower. FlexBV stretches each photo over the **outline bounding box**, so crop photos to exactly that box. Images only appear after relaunching FlexBV. View > Board Images must be ticked.
- Both scans must share one scale (same scanner dpi). Reverse scan needs a flipV vs the CPU scan (IoU 0.92 vs 0.60 for flipH); then phase-correlation shift and mounting-hole similarity refine.
- `.bdv`/`_bdv.sqlite3` hold annotations only. Search in FlexBV: Search menu > part, type refdes, Enter.

### Known gaps / unverified
- **Part-to-photo registration in FlexBV is not confirmed.** A U11 box once appeared vertically mirrored in the upper panel. I changed the layer/mirror maths (`FV @ Mr`, layer 1 = CPU) and placed six corner test parts to calibrate, but did not see the result before the session moved on, then removed the test parts. Redo: add 3 corner marker parts per side, load in FlexBV, confirm they sit on the photo corners.
- **U11 pad positions are approximate (unverified).** U11 was located in `1.jpg` by SIFT matching the user's crop (strong match, 2617 inliers; crop is a 3.14x downscale rotated 90 deg; crop (0,0)->(8594,26104), (w,0)->(8594,28076), (w,h)->(5590,28076), (0,h)->(5590,26104) in full-res px). The pin coordinates inside U11 were estimated by eye from the crop, not measured.
- Board scale is a guess (should be calibrated from a known length, e.g. SO-DIMM slot).
- Unknown which scan is "CPU" by direct inspection: the build treats `2.jpg` as CPU, `1.jpg` as reverse, based on the user's feedback while rotating, not on a part-by-part check.

## 5. The repair that started this (reference case; note lives in the board folder)
MSI Pulse 15 B13V, MS-15851 Ver 1.0, no HDMI and no USB-C. U11 (between the right HDMI and USB-C ports) burnt, marking `5AG1N` = GMT G517G1T11U
(3.4 A active-high USB power switch, SOT-23-5; pins 1 OUT, 2 GND, 3 FLAG, 4 EN, 5 IN). A shorted tantalum next to it (`A8 jd`) kept a short after U11 was removed.
Replaced U11 with a donor 5AG1x and the tantalum with an `E8 jd` part; ports worked. Capacitor value decodes are **(unverified)**.
`5AG7F` is not a G517 marking. MSI GF63 MS-16R3 donor has no USB power-switch IC (VBUS via ferrite beads FR1-3 from +5VSUS), so it is not a source for this part.
Which donor supplied the 5AG1x was not recorded: ask the user.

## 6. Reference projects (read, don't depend on)
- `Junkz3/wrench-board` (source-available; internal repair-shop use OK, no redistribution/hosting): boardview parsers for 16 formats in `api/board/parser/`, three.js viewer in `web/js`, `api/tools/boardview.py` (`bv_*` tools). Its agent needs an Anthropic key and Managed Agents: do not use. No MCP server in it.
- `Junkz3/hermes-wrenchboard` (MIT): Hermes plugin (pane, cards, `@board:` refs, schematic/doc tabs, test plan). It is a client for the hosted WrenchBoard cloud (account, boards uploaded, repairs = $35/mo Pro) and does not do photo boards. Reusable local parts: PDF page render/search (`wrenchboard/local/pdf.py`), per-board store, vocab, plan logic. Its MCP URL setting accepts localhost.
- Honcho memory (`hermes plugins install honcho`): needs an OpenAI-compatible LLM + embeddings endpoint for its server; not needed now since the Studio already has `holographic`.

## 7. Proposed architecture
```
Hermes (Studio or laptop) --MCP over HTTP--> Workbench server (Studio, e.g. :8800)
                                              |- reads board folders: boardviews, photoboard.json, _wb/*, schematic text cache
                                              |- search index (SQLite FTS, disposable, rebuilt from folders)
                                              |- board viewer web page (opens in Hermes preview pane / any browser)
                                              |- exports: FlexBV .brd/.cad + photo attach; launch notes for the Windows laptop
Browser viewer <-- websocket --> same server (Hermes moves the view, user clicks parts)
```
Per-board `_wb/` folder: `repairs/DATE-symptom.md` (front matter: board, date, status, symptom, cause, parts, tags), `measurements.csv`, `notes.md`, `parts.json`, `schematic-index/` (rebuildable text per page; OCR fallback, the GF63 schematic has broken CJK fonts for pdftotext).

## 8. Suggested next steps (in order)
1. Confirm OneDrive on the Studio has the full Schematics tree and that `_tools/` and the MS-15851 folder arrive; fix sync if not.
2. Decide photo-canvas route (section 3). Inspect WorkBenchy project JSON + GenCAD export on MS-15851 scans.
3. Server skeleton on the Studio (uv + FastAPI, launchd service): board loader (`.brd`, `.cad`, `.bdv`, `.fz` + the photoboard sidecar), part/marking/MPN search with alias table (`5AG1x -> G517G1T11U`), repair-note index.
4. MCP tools: `search_parts`, `show_part`, `show_net`, `probe(red,black)`, `log_reading`, `add_part`, `open_in_flexbv_path`. Register in the Studio Hermes; add a standing rule: search repair notes before every new diagnosis, write a note when a repair closes.
5. Viewer page in the preview pane with probe markers and click-to-select.
6. Schematic text index with OCR fallback; datasheet shelf per board.

## 9. Gotchas
- Windows laptop: git-bash `$TMPDIR=/tmp` is not valid for native tools; use `C:/Users/G/AppData/Local/hermes/cache/scratch`. Kill FlexBV with `powershell Stop-Process`, not taskkill. Close FlexBV before rebuilding a photo board (it holds the sqlite file).
- computer_use on FlexBV: no accessibility elements, every click is `unverifiable`; the target window changes with each launch (re-list windows). Dialogs (File > Open) are separate windows with their own window_id.
- Never edit generated `.brd`/jpg/sqlite by hand; edit the sidecar and rebuild.
- Do not touch the `pcb-reveng` containers/volumes without asking. Do not publish any of this (wrench-board licence).
