<!-- Owner: src/index.ts -->

# cortico-world-pomodoro

Cortico World extension providing a Pomodoro focus timer with optional focus-lock signaling, phase transition events, and 7-day focus statistics.

## Tools

| Tool | Tags | Description |
|---|---|---|
| `pomodoro_start` | `act` | Start a focus round (5–120 minutes) with an optional task label. |
| `pomodoro_pause` | `act` | Pause the running timer and release any active focus lock. |
| `pomodoro_resume` | `act` | Resume a paused timer. |
| `pomodoro_extend` | `act` | Extend the active or paused timer by 1–60 minutes. |
| `pomodoro_stop` | `act` | Stop and reset the timer, releasing any focus lock. |
| `pomodoro_status` | `read` | Return current phase, remaining time, and today's completed focus count. |

## Events

- `pomodoro.transition` (`trigger: 'flush'`): emitted when a focus or break phase finishes and `announceTransitions` is enabled.

## Persistence

State and settings are stored in `<deployDir>/plugins/pomodoro.json`. In standalone Cortico deployments, `<deployDir>` resolves from `WorldContext.botDir`.
