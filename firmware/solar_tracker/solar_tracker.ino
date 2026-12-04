// Solar tracker firmware.
//
// Right now this is the first bench test: it reads each light sensor in config.h
// and prints one CSV line per reading, so the Firmware and Electrical teams can
// check the wiring before any motors are connected.
//
// Output (Serial Monitor at SERIAL_BAUD):
//   ms,ldr0,ldr1,ldr2,ldr3
//   500,612,598,640,655
// Each value is 0 to 1023. With the LDR between 5V and the pin and a fixed
// resistor between the pin and GND, more light gives a higher number.

#include "config.h"

unsigned long lastSampleMs = 0;

void printHeader() {
  Serial.print("ms");
  for (uint8_t i = 0; i < LDR_COUNT; i++) {
    Serial.print(",ldr");
    Serial.print(i);
  }
  Serial.println();
}

void printReadings(unsigned long nowMs) {
  Serial.print(nowMs);
  for (uint8_t i = 0; i < LDR_COUNT; i++) {
    Serial.print(',');
    Serial.print(analogRead(LDR_PINS[i]));
  }
  Serial.println();
}

void setup() {
  Serial.begin(SERIAL_BAUD);
  printHeader();
}

void loop() {
  unsigned long nowMs = millis();
  if (nowMs - lastSampleMs >= SAMPLE_INTERVAL_MS) {
    lastSampleMs = nowMs;
    printReadings(nowMs);
  }
}
