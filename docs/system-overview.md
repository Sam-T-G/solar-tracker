# System overview

How the parts connect, and which team owns each one. This is the starting design: change it when a decision in [decisions/](decisions/) changes a part.

```mermaid
flowchart LR
    LDR["Light sensors (LDRs)"] -->|analog readings| MCU["Arduino"]
    MCU -->|control signals| DRV["Motor driver (steppers only)"]
    DRV --> MOT["Motors: servo or stepper [TBD]"]
    MOT --> MOUNT["3D printed mount"]
    MOUNT --> PANEL["Solar panel"]
    PANEL -->|power| OUT["Battery, load, or power meter [TBD]"]
    SUPPLY["Power supply [TBD]"] --> MCU
    SUPPLY --> DRV
```

| Part | Team |
|---|---|
| Light sensors and their wiring | Electrical |
| Arduino code | Firmware |
| Motor driver, motors, power supply, wiring | Electrical |
| Mount, brackets, sensor holder | Mechanical |
| Panel, where its power goes, and the tests | Systems |

## Where two teams' work has to fit together

Most build problems show up where one team's part meets another's: a pin that moved, a hole that doesn't line up with the motor. When you change one of these, update the file listed for it first, then the part, and tell the other team in the pull request.

| Where | Teams | Agreed numbers live in |
|---|---|---|
| Which sensor and motor goes on which Arduino pin | Firmware, Electrical | Pin map in [firmware/README.md](../firmware/README.md) |
| Motor mounting holes, shaft size, and horn or coupler | Mechanical, Electrical | Motor datasheet in [electrical/datasheets.md](../electrical/datasheets.md), parts table in [mechanical/README.md](../mechanical/README.md) |
| Panel size, weight, and mounting holes | Mechanical, Systems | Panel datasheet, parts table in [mechanical/README.md](../mechanical/README.md) |
| Where the light sensors sit and which way each faces | Mechanical, Firmware | Pin map "Position on the mount" column in [firmware/README.md](../firmware/README.md) |
| Supply voltages and current | Electrical, everyone | Power budget in [electrical/README.md](../electrical/README.md) |
