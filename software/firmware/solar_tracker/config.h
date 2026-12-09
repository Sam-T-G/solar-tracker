// Pin numbers and timing for the solar tracker.
// Change pins here, never in the .ino. When a pin changes, update the pin map in
// software/firmware/README.md and the wiring diagram in circuitry/wiring/ in the same commit.
#pragma once

#include <Arduino.h>

// Serial Monitor speed. Set the Serial Monitor to the same number.
constexpr unsigned long SERIAL_BAUD = 115200;

// How often the sketch reads and prints the light sensors, in milliseconds.
constexpr unsigned long SAMPLE_INTERVAL_MS = 500;

// Light sensors (LDRs), each wired as a voltage divider into an analog pin.
// A dual-axis tracker uses 4 sensors; a single-axis tracker uses 2.
// Remove the pins you don't wire so the unused ones don't print noise.
constexpr uint8_t LDR_PINS[] = {A0, A1, A2, A3};
constexpr uint8_t LDR_COUNT = sizeof(LDR_PINS) / sizeof(LDR_PINS[0]);
