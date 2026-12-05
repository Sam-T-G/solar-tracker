# Solar Tracker

Club project: an Arduino reads light sensors and turns a solar panel toward the brightest part of the sky, on a mount built from 3D printed parts. Whether it tracks on one axis or two is still open (see [docs/requirements.md](docs/requirements.md)).

## Repo layout

```
solar-tracker/
├── firmware/                 Arduino code
├── electrical/               schematics, wiring diagrams, power budget, datasheet links
├── mechanical/               CAD source files, STL and STEP exports, print settings
├── bom/                      parts list: part IDs, quantities, costs, where to buy
├── docs/
│   ├── requirements.md       what the tracker has to do and how we test it
│   ├── system-overview.md    how the parts connect and which team owns each connection
│   ├── decisions/            one file per design choice, with the options and why we picked one
│   ├── progress/             each team's dated progress notes
│   ├── meetings/             full-club meeting notes
│   └── testing/              test records and logged data
└── .github/                  issue forms, pull request checklist, automatic checks
```

## Teams

| Team | Works in | GitHub label | Lead |
|---|---|---|---|
| Firmware | `firmware/` | `team: firmware` | [TBD] |
| Electrical | `electrical/` | `team: electrical` | [TBD] |
| Mechanical | `mechanical/`, `bom/` | `team: mechanical` | [TBD] |
| Systems | `docs/requirements.md`, `docs/system-overview.md`, `docs/testing/` | `team: systems` | [TBD] |

The Systems team writes the requirements, puts the firmware, wiring, and printed parts together into one tracker, and runs the tests.

## How we track work

- **Tasks:** each piece of work is a GitHub issue. Click New issue, pick Task, Bug, or Design decision, and choose your team. A GitHub Action (`.github/workflows/label-team.yml`) adds the matching `team:` label so each team can filter its own list.
- **Board:** the [Solar Tracker project](https://github.com/users/Sam-T-G/projects/1) has a Todo / In Progress / Done board for each team. New issues and pull requests get added to it automatically, and closing an issue moves its card to Done. Drag your card to In Progress when you start.
- **Milestones:** issues are grouped into M1 Requirements and design, M2 Bench prototype, M3 Full build, and M4 Field test and demo. The Milestones page shows how many issues are left in each.
- **Progress notes:** at the end of each work session, the team writes a note in `docs/progress/<team>/YYYY-MM-DD.md`. How to write one: [docs/progress/README.md](docs/progress/README.md).
- **Meetings:** full-club meeting notes go in `docs/meetings/YYYY-MM-DD.md`.
- **Decisions:** when we pick between options, like servo or stepper motors, the person who ran the discussion writes it up in `docs/decisions/` so nobody has to re-argue it later.

## Getting started

1. Accept the GitHub invite, then clone the repo:
   ```
   git clone https://github.com/Sam-T-G/solar-tracker.git
   ```
2. Read [CONTRIBUTING.md](CONTRIBUTING.md) for how to name branches and commits and where files go.
3. Firmware: open `firmware/solar_tracker/solar_tracker.ino` in the Arduino IDE. Setup and the first bench test are in [firmware/README.md](firmware/README.md).

## License

MIT ([LICENSE](LICENSE)). Anyone can use, change, and share the code, CAD files, and docs, as long as they keep the copyright notice.
