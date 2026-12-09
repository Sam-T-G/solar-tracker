# Solar Tracker

Club project: an Arduino reads light sensors and turns a solar panel toward the brightest part of the sky, on a mount built from 3D printed parts. Whether it tracks on one axis or two is still open (see [docs/requirements.md](docs/requirements.md)).

**Team portal: https://sam-t-g.github.io/solar-tracker/** (members sign in with Google). Progress notes, meeting notes, requests between teams, decisions, and chat live there instead of in this repo, because the repo is public and those notes name people. Finished decisions and test results get published back into `docs/`.

## Repo layout

```
solar-tracker/
├── software/
│   ├── firmware/             Arduino code
│   └── portal-relay/         the code that runs the team portal (the club relay server and the portal app)
├── circuitry/                schematics, wiring diagrams, power budget, datasheet links
├── cad/                      CAD source files, STL and STEP exports, print settings
├── bom/                      parts list: part IDs, quantities, costs, where to buy
├── docs/
│   ├── requirements.md       what the tracker has to do and how we test it
│   ├── system-overview.md    how the parts connect and which team owns each connection
│   ├── decisions/            decided design choices, published from the portal
│   └── testing/              finished test records (published from the portal) and logged data
├── portal/                   the page for the team portal (GitHub Pages)
├── scripts/publish.mjs       copies decided decisions and test records from the portal into docs/
└── .github/                  issue forms, pull request checklist, automatic checks
```

## Teams

| Team | Works in | GitHub label | Lead |
|---|---|---|---|
| Software | `software/` | `team: software` | [TBD] |
| Circuitry | `circuitry/` | `team: circuitry` | [TBD] |
| CAD | `cad/` | `team: cad` | [TBD] |

You can be on more than one team. CAD and Circuitry share `bom/`: each team adds the parts it picks. `docs/` holds the requirements, system overview, decisions, and test records for the whole tracker, and no single team owns it. Requirements, putting the tracker together, and tests go to the teams whose parts they involve: the light sensor bench test is Software and Circuitry, and fitting the panel to the mount is CAD and Circuitry.

## How we track work

- **Tasks:** each piece of work is a GitHub issue. Click New issue, pick Task, Bug, or Design decision, and choose your team. A GitHub Action (`.github/workflows/label-team.yml`) adds the matching `team:` label so each team can filter its own list.
- **Board:** the [Solar Tracker project](https://github.com/users/Sam-T-G/projects/1) has a Todo / In Progress / Done board for each team. New issues and pull requests get added to it automatically, and closing an issue moves its card to Done. Drag your card to In Progress when you start.
- **Milestones:** issues are grouped into M1 Requirements and design, M2 Bench prototype, M3 Full build, and M4 Field test and demo. The Milestones page shows how many issues are left in each.
- **Team status:** each team keeps a "working on" and "blocked on" line on the portal's home page, next to its open GitHub issues and latest note.
- **Progress notes:** at the end of each work session, someone on the team writes a progress note in the portal (Notes > Write a progress note). Attach bench photos and files to the note. Put the numbers in: readings, print times, measured voltages.
- **Meetings:** full-club meeting notes go in the portal as Meeting notes. Turn each action item into a GitHub issue.
- **Requests:** when your team needs something from another team (a shaft diameter, a pin, a review), ask in the portal's Requests so it doesn't get lost in chat. Whoever takes it claims it, then resolves it with what they did and a link.
- **Decisions:** when we pick between options, like servo or stepper motors, write a Decision in the portal: the options, what we picked, and why. Once it's marked decided, `node scripts/publish.mjs` (or Claude) commits it to `docs/decisions/` without member names, so nobody has to re-argue it later.
- **Chat:** the portal's Chat has an Everyone channel and one channel per team. `@Name` or `@team` puts it in their inbox, and new requests, decisions, and mentions are posted in the club Discord.

## Getting started

1. Accept the GitHub invite, then clone the repo:
   ```
   git clone https://github.com/Sam-T-G/solar-tracker.git
   ```
2. Read [CONTRIBUTING.md](CONTRIBUTING.md) for how to name branches and commits and where files go.
3. Arduino code: open `software/firmware/solar_tracker/solar_tracker.ino` in the Arduino IDE. Setup and the first bench test are in [software/firmware/README.md](software/firmware/README.md).

## License

MIT ([LICENSE](LICENSE)). Anyone can use, change, and share the code, CAD files, and docs, as long as they keep the copyright notice.
