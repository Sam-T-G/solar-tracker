# Bill of materials

[bom.csv](bom.csv) lists every part in the tracker. The CAD and Circuitry teams keep it up to date: each adds the parts it picks. GitHub shows it as a table, and it opens in Excel or Google Sheets.

## Part IDs

- `M-###`: parts we make: 3D printed, cut, or drilled. CAD files use this ID ([cad/README.md](../cad/README.md)).
- `P-###`: parts we buy: the Arduino, panel, motors, sensors, screws, wire.

Take the next free number. Never reuse a number: if we drop a part, set its status to `dropped` and leave the row.

## Columns

| Column | What goes in it |
|---|---|
| `id` | `M-001` or `P-001` |
| `name` | What the part is, with the model number for bought parts |
| `qty` | How many one tracker needs |
| `team` | Which team picked it and is responsible for it: `software`, `circuitry`, or `cad` |
| `supplier` | Where we buy it, or `printed` |
| `link` | Product page or CAD link |
| `unit_cost_usd` | Price for one, so we can total the budget |
| `status` | `need`, `ordered`, `have`, or `dropped` |
| `notes` | Anything else: substitutes, who has it, lead time |
