# Design decisions

When the club picks between options, the person who ran the discussion writes it down here: what the options were, what we picked, and why. New members can then see why the tracker is built the way it is, and we don't re-argue a settled choice.

- One file per decision, numbered in order: `0001-single-or-dual-axis.md`, `0002-servo-or-stepper.md`.
- Copy [_template.md](_template.md) to start.
- If a later decision changes an earlier one, set the old file's status to "replaced by 0007" and keep the file.
- Link the decision from the issue where it was discussed and from [requirements.md](../requirements.md) if it fills a `[TBD]` there.

## Decisions to make first

| Decision | Teams | File |
|---|---|---|
| One axis or two | Systems, Mechanical | [TBD] |
| Servo or stepper motors | Electrical, Mechanical | [TBD] |
| Light sensors, sun position math, or both | Firmware, Systems | [TBD] |
| Which Arduino board | Firmware, Electrical | [TBD] |
| Which CAD tool | Mechanical | [TBD] |
