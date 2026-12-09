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
| Light sensors and their wiring | Circuitry |
| Arduino code | Software |
| Motor driver, motors, power supply, wiring | Circuitry |
| Mount, brackets, sensor holder | CAD |
| Panel and where its power goes | Circuitry |

Each test in [testing/](testing/) is run by the teams whose parts it checks.

## Where two teams' work has to fit together

Most build problems show up where one team's part meets another's: a pin that moved, a hole that doesn't line up with the motor. When you change one of these, update the file listed for it first, then the part, and tell the other team in the pull request.

| Where | Teams | Agreed numbers live in |
|---|---|---|
| Which sensor and motor goes on which Arduino pin | Software, Circuitry | Pin map in [software/firmware/README.md](../software/firmware/README.md) |
| Motor mounting holes, shaft size, and horn or coupler | CAD, Circuitry | Motor datasheet in [circuitry/datasheets.md](../circuitry/datasheets.md), parts table in [cad/README.md](../cad/README.md) |
| Panel size, weight, and mounting holes | CAD, Circuitry | Panel datasheet in [circuitry/datasheets.md](../circuitry/datasheets.md), parts table in [cad/README.md](../cad/README.md) |
| Where the light sensors sit and which way each faces | CAD, Software | Pin map "Position on the mount" column in [software/firmware/README.md](../software/firmware/README.md) |
| Supply voltages and current | Circuitry, everyone | Power budget in [circuitry/README.md](../circuitry/README.md) |
