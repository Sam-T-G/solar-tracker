# Testing

One file per test run, named `T-001-ldr-bench.md` with the next free number, copied from [_template.md](_template.md). Each test checks a requirement from [requirements.md](../requirements.md) (R-1, R-2, ...), so we can show which requirements pass at the demo.

Raw data (CSV logs from the Serial Monitor, power readings) goes in `data/`, named `YYYY-MM-DD-<what>.csv`. [firmware/README.md](../../firmware/README.md) has the command that saves the Arduino's output straight to a CSV.
