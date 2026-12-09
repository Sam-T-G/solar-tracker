# Firmware

The Software team's Arduino code for the tracker. Board: Arduino Uno [TBD: confirm once the team picks a board; the sketch also compiles for the Uno R4 Minima].

## Open, build, and upload

**Arduino IDE:** File > Open > `software/firmware/solar_tracker/solar_tracker.ino`. Pick the board and port under Tools, then click Upload.

**Command line (arduino-cli):**

```
arduino-cli compile --fqbn arduino:avr:uno software/firmware/solar_tracker
arduino-cli board list                                    # find the port, e.g. /dev/cu.usbmodem1101 or COM3
arduino-cli upload  --fqbn arduino:avr:uno -p <port> software/firmware/solar_tracker
```

For an Uno R4 Minima, swap `arduino:avr:uno` for `arduino:renesas_uno:minima`.

## What the sketch does now: light sensor bench test

The starter sketch reads every light sensor listed in `config.h` (A0 to A3) and prints one CSV line every 500 ms:

```
ms,ldr0,ldr1,ldr2,ldr3
500,612,598,640,655
```

Each value is 0 to 1023. Wire each LDR between 5V and its analog pin, and a fixed resistor between that pin and GND (10 kΩ is a common starting value), so more light gives a higher number. Cover one sensor with your hand: its number should drop and the others shouldn't.

To read it, open the Serial Monitor at 115200 baud. To save a log for a test record in `docs/testing/`, run this from the top of the repo:

```
arduino-cli monitor -p <port> -c baudrate=115200 -q > docs/testing/data/YYYY-MM-DD-ldr-bench.csv
```

Press Ctrl+C to stop.

## Files

- `solar_tracker/solar_tracker.ino`: `setup()` and `loop()`.
- `solar_tracker/config.h`: pin numbers and timing. Change pins here only.
- `solar_tracker/secrets.h`: Wi-Fi logins or keys, if we ever need them. Git ignores this file.

As the code grows, give each part its own `.h` and `.cpp` pair inside `solar_tracker/` (for example `sensors.h`/`sensors.cpp` and `motors.h`/`motors.cpp`). The Arduino IDE compiles every `.cpp` file in the sketch folder.

## Pin map

The wiring diagram in `circuitry/wiring/` has to match this table. If you change a pin, change `config.h`, this table, and the diagram in the same pull request.

| Pin | Connected to | Position on the mount |
|---|---|---|
| A0 | Light sensor 0 | [TBD] |
| A1 | Light sensor 1 | [TBD] |
| A2 | Light sensor 2 | [TBD] |
| A3 | Light sensor 3 | [TBD] |
| [TBD] | Motor 1 | [TBD] |
| [TBD] | Motor 2 (dual-axis only) | [TBD] |

## Build check on GitHub

Every push to `main` and every pull request that changes `software/firmware/` compiles the sketch for the Uno (`.github/workflows/firmware.yml`). If the team switches boards, change `FQBN` in that file too.
