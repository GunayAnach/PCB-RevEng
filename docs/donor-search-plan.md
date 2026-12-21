# Donor Search: plan

Status: plan, 2026-12-20. Nothing built yet. Companion to `HANDOVER-board-workbench.md` (laptop session).

## What it is for
The aim is to pull a donor part fast. Each of about 300 boards gets its parts entered under the microscope (around one board a day). After that, one search answers "which board on the shelf has a `5AG1?`, a `G517G1T11U`, or a SOT-23-5 next to the HDMI port".
Speed of entry comes first, accuracy second. A part is a box on the photo plus a name. Footprints, pins and nets are optional.

## Where the data lives
- **Source of truth:** the board's own folder, `Schematics/<Category>/<Model> - <Board id>/`, for example `Laptops/MSI Pulse 15 B13V - MS-15851/`.
  - `photos/top.jpg`, `photos/bottom.jpg`: originals, never edited.
  - `<folder name>.pcbrev.json`: the PCB RevEng project (photos referenced, not embedded, with alignment and boxes).
  - `parts.json`: a flat export of the boxes (ref, marking, MPN, package, side, box mm, note, evidence), written on every save so other tools can read it without the app.
  - Downloaded schematics and boardviews sit beside them, as today.
  - `_wb/repairs/DATE-symptom.md`, as described in the handover.
- **Search index:** SQLite FTS in the container's `/data` volume. It is a cache, rebuilt from the folders (by mtime) and safe to delete.
- **Container access:** `compose.yaml` gets a read-write bind of the Schematics folder at `/schematics`. Today only Business Projects is mounted, read-only.

## Schematics sync
Since 2026-12-21, SyncTray profile `bb20696f` bisyncs `Onedrive:Schematics` with `/Volumes/AI-Models/OneDrive/Schematics` every 5 minutes.
The first `--resync` found no folders that exist only in the old local copy (so nothing stale gets re-uploaded). Six newer folders come down from OneDrive, including MS-15851.
Never run a second writer (rsync) on this tree. Categories: **Laptops** and **Macbooks** only.

## Daily routine (what the UI must make easy)
1. **New board**: Donor tab ▸ *New board*. Enter or pick the category and model, then the board id. This creates the folder and an empty project.
2. **Find docs** (Hermes): *Find schematic / boardview*. Hermes searches the web, lists candidates with sizes and sources, downloads only what you tick, and saves it into the folder.
3. **Photos**: phone photos on white paper via a QR code / LAN upload page into the open board (or scans dropped into `photos/`; a scan's dpi gives the exact mm scale).
   - Auto-orient (EXIF), Auto-align back to front (existing `/api/align`), set the scale from the board width.
   - One button, *Looks right*, accepts the result.
4. **Box entry** (new **Box** tool, key `B`). It is keyboard-first, for use at the microscope:
   - Drag a box on the photo. A small card opens at the cursor with **Ref**, **Marking**, then optional MPN / Package / Note.
   - `Enter` saves and the tool is ready for the next box. `Tab` moves between fields. `Esc` cancels.
   - The side comes from the photo you are on.
   - Ref suggestions continue the series (U11 → U12) and warn on duplicates.
   - The marking field keeps exactly what you read, including `?` for unreadable characters.
   - A box is a component with `fpId:"box"` (size in mm, value = marking). It can be upgraded to a real footprint later without losing data.
5. **Save** is automatic: on every box, to the folder (project + `parts.json`). The browser autosave stays as a backup. A status line shows "Saved to <folder>" or the error.
6. **Ask Hermes** in the room chat: "process the boardview". Hermes:
   - imports the boardview;
   - asks you to click 3–4 parts it can name (or uses your boxes) to register the boardview onto the photos;
   - proposes boxes for every boardview part as review suggestions;
   - optionally estimates the package from the photo (Phase 3).
7. Open the board tomorrow from the Donor tab list. It loads from the folder.

## Donor tab layout
- **Left: board list.** Every folder under Schematics, with chips: boardview ✓/✗, schematic ✓/✗, photos ✓/✗, parts entered (n), DONOR tag (from the folder name). Filter by brand, category or state ("needs photos", "no parts yet").
- **Top: one search box.** Matches ref, marking, MPN, package, net and note.
  - Marking match tolerates `?` wildcards, look-alikes (0/O, 1/I/l/7, 5/S, 8/B, 2/Z) and a trailing lot/date code (`5AG1N` finds `5AG1x`).
  - An alias table (`5AG1 → GMT G517G1T11U`) links markings to part numbers; Hermes can add entries.
- **Results:** board, ref, marking, package, a crop of the photo box (thumbnail), and the source (hand-entered or boardview). Click a result to open that board zoomed to the part with it highlighted.

## Boardview import
Counts in the current copy: 76 `.brd`, 19 `.bvr`, 15 `.tvw`, 13 `.cad`, 10 `.bdv`, 4 `.fz`, 1 `.gr`. That is 110 of 172 boards with a boardview and 150 with a PDF.

| Format | Plan |
|---|---|
| `.brd` Test_Link (plain or XOR-obfuscated), `.bdv`, `.bvr` | reuse wrench-board's Python parsers |
| `.cad` GenCAD | parser (already proven on the laptop) |
| `.fz` (ASUS, encrypted) | wrench-board / OpenBoardView parser |
| `.tvw` (Tebo), `.gr` | use a wrench-board parser if it has one; otherwise list as "boardview present, not readable" |

Parsed parts, pins and nets go into the index straight away, so a board with a boardview is searchable before any photo exists.

**Sources:** PCB RevEng is internal-only (no resale or redistribution), so wrench-board's parsers (`api/board/parser/`, 16 formats, Python), viewer and tools may be reused directly, alongside OpenBoardView. Prefer reusing wrench-board's Python parsers over porting from C++.

## Phases
1. **MVP for the daily routine:**
   - Schematics bind mount;
   - folder-backed open/save (`/api/board-folder/...`);
   - New board;
   - Box tool and its card;
   - `parts.json`;
   - Donor tab with board list and search over hand-entered boxes;
   - startup tour step.
2. **Boardviews:** parsers (brd/bdv/bvr/cad), index of every board, boardview-to-photo registration from 3–4 picked parts, suggested boxes.
3. **Hermes help:**
   - find and download schematics and boardviews;
   - schematic PDF text index (OCR fallback) so refs and MPNs from the BOM pages are searchable;
   - package estimate from the photo crop using the board's mm scale;
   - MCP tools (`search_parts`, `show_part`, `add_part`) for the repair workbench in the handover.

## Read-only board inspection

In Donor Search, select a board and choose **Inspect board**. The new tab reads its original files from the same folder. Select the boardview and matching schematic PDFs. Click a pad or search an exact reference/net name to list connected pads and matching schematic pages; click a recognized schematic label to locate it in the boardview. Choose a connected-pad result to center it and switch sides when needed.

The first importer supports plain-text BRD2 and Test Link `.brd` files. PDFs with a text layer cross-reference by exact text; image-only PDFs can be browsed but are not OCR-indexed. Dashed lines indicate logical net membership, not PCB layers, copper geometry, or measurements. Pad numbers in these formats are import order; verify the physical package pinout before probing. Unsupported boardviews can be replaced with a supported export in the same folder; an unsupported boardview does not stop the PDF from opening. The inspector does not edit donor parts, project data or original files.

## Photo capture
Flatbed scan at 600 dpi is preferred: there is no perspective, the mm scale is exact from the dpi, and lighting is even. Package-size matching needs that.
Phone on white paper is supported: the board-on-white outline gives the perspective correction.
