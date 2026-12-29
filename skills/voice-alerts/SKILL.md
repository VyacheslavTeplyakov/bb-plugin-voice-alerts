---
name: voice-alerts
description: "Speaks concise Russian voice notifications via local Piper TTS (Ruslan) when user attention is required. Use to speak an actionable alert, test playback, check DND/status, or mute/unmute voice alerts."
---

# Voice Alerts

Local Russian Piper TTS (`ru_RU-ruslan-medium`) alerts for actionable BB events.

## When to call `voice_alert`

Call the `voice_alert` tool **only** when the user's attention, decision, or review is genuinely needed:
- A task or deliverable is complete and ready for user review
- A blocking decision, trade-off, or clarification is needed
- An important failure occurred that requires manual intervention

Do **not** call `voice_alert` for routine progress updates or intermediate handoffs to another thread/subagent. Keep `message` to 1–2 short natural Russian sentences without raw code, file paths, or URLs (truncated to `maxChars`, default 220).

## Automatic triggers

- `interaction.pending` (questions, approvals, forms) — spoken with high priority
- `thread.failed` — spoken with high priority
- `thread.idle` — spoken only for root chats (`parentThreadId === null`) that did not already speak via `voice_alert` or `interaction.pending` in that turn
- `experimental_thread.read` — cancels queued automatic alerts for that thread

## CLI commands

```sh
bb voice-alerts status [--json]
bb voice-alerts test [--force]
bb voice-alerts say "<phrase>" [--force] [--json]
bb voice-alerts mute [--thread <threadId>]
bb voice-alerts unmute [--thread <threadId>]
```

## Settings (`bb plugin config voice-alerts set <key> <value>`)

- `enabled` (`true`): master switch
- `speakRootIdle` (`true`): speak when a root chat finishes without a prior voice alert
- `speakInteractions` (`true`): speak on questions and approvals
- `speakFailures` (`true`): speak on thread errors
- `respectSwayncDnd` (`true`): stay silent when `swaync-client -D` reports `true`
- `playChime` (`true`): prepend a short chime + DAC wake-up silence before speech so PipeWire never clips the first syllable
- `piperBin`: path to `piper` executable (default `~/.local/share/bb-voice-alerts/venv/bin/piper`)
- `modelPath`: path to Piper `.onnx` model (default `~/.local/share/bb-voice-alerts/models/ru_RU-ruslan-medium.onnx`)
- `volume` (`0.1`–`1.5`, default `0.9`)
- `lengthScale` (`0.5`–`1.5`, default `1.0`; lower is faster)
- `maxChars` (`40`–`500`, default `220`)
