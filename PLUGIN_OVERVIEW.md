Hear short spoken alerts from BB only when your attention is actually needed, synthesized locally on CPU with Piper TTS and zero cloud calls.

## What you get

- **Actionable automatic alerts** for pending questions, approval prompts, thread errors, and completed root chats (child/subagent threads and side chats stay quiet on idle).
- **The `voice_alert` agent tool** so agents can speak a concise status or decision request directly, automatically suppressing a duplicate completion announcement for the same turn.
- **Clean playback on Linux** with a FIFO speech queue, automatic cancellation when you open the thread, markdown/code stripping, and an optional chime with DAC wake-up silence so PipeWire never clips the first syllable.
- **Do Not Disturb awareness** via `swaync-client -D` (configurable) plus global and per-thread muting from the `bb voice-alerts` CLI.

## How it works

When an actionable BB lifecycle event fires or an agent calls `voice_alert`, the plugin sanitizes the text, queues it, synthesizes a temporary WAV with local `piper` ONNX on CPU (0 MB idle RAM), prepends wake-up silence and an optional soft chime, and plays it through `pw-play`, `paplay`, or `aplay`.

Use `bb voice-alerts status`, `bb voice-alerts test`, `bb voice-alerts say "<text>"`, `bb voice-alerts mute`, and `bb voice-alerts unmute` to test and control playback.

## Requirements

- Linux workstation with PipeWire (`pw-play`), PulseAudio (`paplay`), or ALSA (`aplay`).
- Local `piper-tts` installation and a Piper `.onnx` voice model (defaults to Russian `ru_RU-ruslan-medium`, configurable to any Piper voice). An installer script is included in the repository.
