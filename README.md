# WorkBenchy

Internal board workbench for repair: trace boards from photos into schematics and layouts,
browse boardviews and schematics side by side, and keep a searchable index of every part on
every donor board.

## Run
`./run.sh` on the Docker host starts two containers:
- `workbenchy`: web app + API on `:8780` (HTTP) and `:8443` (HTTPS, self-signed)
- `workbenchy-fp`: KiCad renderer for footprints, 3D and KiCad project export

Bind mounts: `SCHEMATICS_DIR` (board folders, read-write) and `PROJECTS_DIR` (read-only).

## Sections
- **Donor**: board folders under `Schematics/<Laptops|Macbooks>/`, boardview + schematic viewer,
  photos with skew alignment, part boxes and notes, look-alike marking search.
- **Visual editor / Schematic / BOM / Nets / 3D**: photo-driven board tracing and KiCad export.
- **Projects**: saved boards and versions.
- **Hermes** (header chip): connection to the Hermes agent used for AI features.

## Docs
`docs/workbenchy-deploy-plan.md`: hosting, sign-in and the Hermes connector.
