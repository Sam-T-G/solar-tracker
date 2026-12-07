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
- **Photos:** attach bench and build photos to the portal note they belong to (up to 20 MB each; the portal removes phone location data). Only commit a photo when a published doc in `docs/` needs it: keep it under 2 MB and put it in `docs/img/`.
- **Passwords and keys:** this repo is public, so never commit passwords, API keys, or Wi-Fi logins. If the board ever needs Wi-Fi, put the login in `firmware/solar_tracker/secrets.h`, which git ignores.

## The portal's code

`software/portal-relay/` is the club relay server that runs the portal; the portal app is `client/portal/` inside it, and `PORTAL.md` there explains how it works. It's a copy of the club's deck-relay repo, which is where changes are made. To bring this copy up to date after a change there: `git subtree pull --prefix software/portal-relay <path to deck-relay> main --squash`. Don't edit the copy here directly.

## Notes and decisions

Progress notes, meeting notes, and decisions are written in the [team portal](https://sam-t-g.github.io/solar-tracker/), not in this repo, because the repo is public and notes name people. Decided decisions and finished test records are published into `docs/` with `node scripts/publish.mjs`, which skips any doc that still has a member's name in it.
