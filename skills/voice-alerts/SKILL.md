---
name: voice-alerts
description: "Speaks concise Russian voice notifications via local Piper TTS (Ruslan) ONLY when explicitly called by an agent, while playing a subtle chime on task completion. Use to alert the user when a task is truly done or needs their decision/help."
---

# Voice Alerts

Local Russian Piper TTS (`ru_RU-ruslan-medium`) alerts for BB on Linux.

## How speech vs chime works

- **Automatic lifecycle events never speak aloud** — completing a turn (`thread.idle`), pending interactions, and errors only play a short soft chime (`chimeOnIdle`, configurable to `all | root | off`).
- **Voice is 100% agent-driven** via the `voice_alert` tool (and manual CLI commands).

## When to call `voice_alert`

Call the `voice_alert` tool **only** when the user's attention, decision, or review is genuinely needed:
- You truly finished the user's task/deliverable and it is ready for their review
- You need their decision, answer, clarification, or manual help
- You hit a blocking failure requiring user intervention

Do **not** call `voice_alert` when delegating work to another thread/subagent, waiting on child tasks, or finishing an intermediate handoff. Keep `message` to 1–2 short natural Russian sentences without raw code, file paths, or URLs (truncated to `maxChars`, default 220).

## CLI commands

```sh
bb voice-alerts status [--json]
bb voice-alerts test [--force]
bb voice-alerts chime [--force]
bb voice-alerts say "<phrase>" [--force] [--json]
bb voice-alerts mute [--thread <threadId>]
bb voice-alerts unmute [--thread <threadId>]
```

## Settings (`bb plugin config voice-alerts set <key> <value>`)

- `enabled` (`true`): master switch
- `chimeOnIdle` (`"all"`): chime-only sound on turn completion (`all` | `root` | `off`)
- `playChime` (`true`): prepend a short chime + 180 ms DAC wake-up silence before speech
- `respectSwayncDnd` (`true`): stay silent when `swaync-client -D` reports `true`
- `piperBin`: path to `piper` executable (default `~/.local/share/bb-voice-alerts/venv/bin/piper`)
- `modelPath`: path to Piper `.onnx` model (default `~/.local/share/bb-voice-alerts/models/ru_RU-ruslan-medium.onnx`)
- `volume` (`0.1`–`1.5`, default `0.9`)
- `lengthScale` (`0.5`–`1.5`, default `1.0`; lower is faster)
- `maxChars` (`40`–`500`, default `220`)
