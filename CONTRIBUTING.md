# Contributing

## Branches

`main` holds work that builds and that the team agreed on. Do your work on a branch named `<team>/<what-you're-doing>`:

```
git checkout -b firmware/ldr-bench-test
git checkout -b mechanical/M-002-panel-bracket
```

When it's ready, push the branch and open a pull request into `main`. Someone who didn't write it reviews it before it merges: a teammate for code or CAD, and someone from the other team when the change touches their part (a new pin, a moved mounting hole).

## Commits

Start the message with the area you changed, then say what changed:

```
firmware: print light sensor readings as CSV
mechanical: M-002 panel bracket rev B, mounting holes moved 2 mm out
electrical: wiring diagram rev A for the light sensors
docs: firmware progress note for 2026-12-10
```

Keep each commit to one change, so a firmware change and a CAD export go in separate commits.

## Pull requests

The pull request form asks what changed, which issue it closes (`Closes #12` closes issue 12 when the PR merges), and how you checked it. Any pull request that changes `firmware/` runs the firmware build check (`.github/workflows/firmware.yml`), and it has to pass before you merge.

## Where files go

- **Part IDs:** every part gets an ID from [bom/README.md](bom/README.md): `M-001` for parts we print or make, `P-001` for parts we buy. Use the ID in CAD file names, the BOM, and issue titles so all three point at the same part.
- **CAD files:** commit the source file and its exports together, named `M-001-base-plate_revA.step`. Move to the next revision letter when a part changes after it has been printed. Details: [mechanical/README.md](mechanical/README.md).
- **File size:** GitHub warns on files over 50 MB and rejects files over 100 MB. Keep each file under 25 MB, and check with the Mechanical lead before committing a bigger CAD file.
- **Datasheets:** link them in [electrical/datasheets.md](electrical/datasheets.md) instead of committing the PDFs.
- **Photos:** keep each under 2 MB, in the `img/` folder next to the note that uses them.
- **Passwords and keys:** this repo is public, so never commit passwords, API keys, or Wi-Fi logins. If the board ever needs Wi-Fi, put the login in `firmware/solar_tracker/secrets.h`, which git ignores.

## Progress notes

Each team writes a dated note after every work session. How: [docs/progress/README.md](docs/progress/README.md).
