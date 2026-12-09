# Requirements

What the tracker has to do, and how we'll test it. No single team owns this file: each team keeps the rows about its own parts up to date. When a `[TBD]` gets filled by picking between options, write it up as a Decision in the [portal](https://sam-t-g.github.io/solar-tracker/#/decisions), and link the published file in [decisions/](decisions/) here.

## Basics

| Item | Value | Decided in |
|---|---|---|
| Tracking axes | [TBD]: one axis (turns east to west) or two (east to west, plus tilt up and down) | [TBD] |
| How it finds the sun | [TBD]: compare light sensor readings, calculate the sun's position from the time and location, or both | [TBD] |
| Motors | [TBD]: servo or stepper | [TBD] |
| Panel | [TBD]: size, watts, weight | [TBD] |
| Arduino board | [TBD] | [TBD] |
| Where it runs | [TBD]: indoors under a lamp, outdoors, or both | [TBD] |
| Budget | [TBD] | [TBD] |
| Demo date | [TBD] | [TBD] |

## What it must do

Number each requirement (R-1, R-2, ...) and write it so a test can pass or fail it. "Tracks well" can't be tested. "Turns to face a lamp moved 90° within 30 seconds" can.

| ID | Requirement | Tested by |
|---|---|---|
| R-1 | [TBD] | [TBD] |

## How we'll show it works

Pick one or both for the demo [TBD]:

- **Tracked vs. fixed panel, outdoors:** run the tracker next to an identical panel that stays fixed facing south, over the same hours, and log the power from both. The extra energy the tracker collects is the result to report. This needs two matching panels and a way to measure each panel's output.
- **Lamp test, indoors:** move a lamp around the tracker and record how far off the panel points and how long it takes to catch up. This needs one panel and works on a demo table.

Each test run gets a Test record in the [portal](https://sam-t-g.github.io/solar-tracker/). Once it has a result, it is published to [testing/](testing/).
