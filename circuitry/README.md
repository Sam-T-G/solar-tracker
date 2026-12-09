# Circuitry

The Circuitry team's schematics, wiring diagrams, and power budget for the tracker.

## Folders

- `schematics/`: the schematic source files and a PDF export of each revision (`schematic_revA.pdf`). Tool: [TBD]. KiCad is free and opens on Mac, Windows, and Linux.
- `wiring/`: wiring diagrams as PNG or PDF (`wiring_revA.png`), plus photos of the real wiring when it's built. The pin numbers have to match the pin map in [software/firmware/README.md](../software/firmware/README.md).
- [datasheets.md](datasheets.md): links to the datasheet for every electrical part in the BOM.

## Power budget

Fill this in once the motors and panel are picked. Hobby servos and steppers can pull more current than the Arduino's 5V pin can supply, so the motors will likely need their own supply. Check the motor datasheet's stall current before wiring them to the board.

| Part | BOM ID | Voltage | Current, normal | Current, peak (stall) | Powered from |
|---|---|---|---|---|---|
| Arduino | P-001 | [TBD] | [TBD] | [TBD] | [TBD] |
| Light sensors (x4) | [TBD] | [TBD] | [TBD] | [TBD] | Arduino 5V |
| Motor 1 | [TBD] | [TBD] | [TBD] | [TBD] | [TBD] |
| Motor 2 (dual-axis only) | [TBD] | [TBD] | [TBD] | [TBD] | [TBD] |

## Where the panel's power goes

[TBD]: charge a battery, run the tracker itself, or go to a load so we can measure it for the tracked-vs-fixed test in [docs/requirements.md](../docs/requirements.md).
