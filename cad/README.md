# CAD

The CAD team's files and 3D printed parts for the mount.

CAD tool: [TBD]. The whole team should use one tool so everyone can open each other's files.

## Folders

- `source/`: source files, one folder per part, named by part ID: `source/M-001-base-plate/`. If the CAD tool keeps files online (Onshape, Fusion), put the share link in the parts table below and still commit a STEP export at each revision, so we still have the part if someone loses access to the account.
- `exports/`: files for printing and sharing. STL for the slicer, STEP for other CAD tools, and the slicer project (`.3mf`) so the next person prints with the same settings.

## File names and revisions

`M-001-base-plate_revA.stl`

- `M-001` is the part ID from [bom/README.md](../bom/README.md).
- `revA` is the revision. Move to `revB` when the part changes after it has been printed, so a printed part can always be matched to its file. Keep old revisions until the new one is printed and tested.

## Parts table

Update this row whenever you export, print, or test a part.

| ID | Part | Rev | CAD link | Material | Infill | Supports | Print time | Status |
|---|---|---|---|---|---|---|---|---|
| M-001 | [TBD] | A | [TBD] | [TBD] | [TBD] | [TBD] | [TBD] | designing |

Status is one of: designing, printed, tested, in the build.

## Material for parts in the sun

PLA starts to soften at about 55 to 60 °C, and a dark part sitting in direct summer sun can get that hot. If the tracker runs outdoors, print the parts that hold the panel's weight in PETG or ASA, if the club's printer can print them. [TBD: which printer and materials we have.]

## Printing a part

1. Export the STL from the latest revision into `exports/`.
2. Slice it and save the slicer project (`.3mf`) next to the STL.
3. Fill in the parts table row: material, infill, supports, print time.
4. Log the print in your team's progress note in the portal: whether it came out, what went wrong, and what you changed.
