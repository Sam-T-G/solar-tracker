# Testing

Finished test records, one file per test run, named `T-001-<name>.md`. Each one checks a requirement from [requirements.md](../requirements.md) (R-1, R-2, ...), so we can show which requirements pass at the demo.

Write the record in the [portal](https://sam-t-g.github.io/solar-tracker/) as a Test record: it starts with setup, steps, what counts as a pass, and the result. Once the result is Pass or Fail and it is marked Ready to publish, `node scripts/publish.mjs` (or Claude) commits it here without member names.

Raw data (CSV logs from the Serial Monitor, power readings) goes in `data/`, named `YYYY-MM-DD-<what>.csv`. [software/firmware/README.md](../../software/firmware/README.md) has the command that saves the Arduino's output straight to a CSV.
