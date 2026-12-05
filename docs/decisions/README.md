# Design decisions

The design choices the club has made: what the options were, what we picked, and why. New members can see why the tracker is built the way it is, and nobody re-argues a settled choice.

- Each decision is written and discussed in the [portal](https://sam-t-g.github.io/solar-tracker/#/decisions) first. The portal's Decisions page also lists the GitHub decision issues that don't have a doc yet.
- Once a decision is marked Decided and Ready to publish, `node scripts/publish.mjs` (or Claude) commits it here as `NNNN-<name>.md`, numbered in order. The script skips any decision that still has a member's name in it, because this repo is public.
- If a later decision changes an earlier one, say so in the new decision and link the old file. Keep the old file.
- Link the published file from the issue where it was discussed and from [requirements.md](../requirements.md) if it fills a `[TBD]` there.

## Decisions to make first

| Decision | Teams | Issue | File |
|---|---|---|---|
| One axis or two | Systems, Mechanical | [#1](https://github.com/Sam-T-G/solar-tracker/issues/1) | [TBD] |
| Servo or stepper motors | Electrical, Mechanical | [#2](https://github.com/Sam-T-G/solar-tracker/issues/2) | [TBD] |
| Light sensors, sun position math, or both | Firmware, Systems | [#3](https://github.com/Sam-T-G/solar-tracker/issues/3) | [TBD] |
| Which Arduino board | Firmware, Electrical | [#4](https://github.com/Sam-T-G/solar-tracker/issues/4) | [TBD] |
| Which CAD tool | Mechanical | [#5](https://github.com/Sam-T-G/solar-tracker/issues/5) | [TBD] |
