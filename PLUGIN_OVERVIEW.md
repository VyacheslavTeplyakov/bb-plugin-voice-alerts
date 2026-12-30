Give BB agents a local Piper TTS voice tool (`voice_alert`) to speak only when your attention is actually needed, while routine chat completions play only a subtle chime.

## What you get

- **Zero automatic voice spam**: lifecycle events never speak aloud on their own, so coordinator threads delegating work to subagents stay quiet instead of announcing unfinished work.
- **Subtle chime on task completion**: finished turns play only a short soft harmonic chime (no Piper CPU overhead, configurable via `chimeOnIdle`: `all`, `root`, or `off`, and automatically skipped right after `voice_alert` in the same turn).
- **Agent-driven `voice_alert` tool**: agents decide when to speak a concise natural Russian sentence (task truly done, decision or help needed, blocker), with markdown/code stripping and a FIFO queue.
- **PipeWire-safe playback & DND**: 180 ms DAC wake-up silence + optional chime prevents clipped audio starts, and `swaync-client -D` Do Not Disturb is respected automatically.

## How it works

Routine completions enqueue a lightweight standalone PCM chime WAV played directly through `pw-play`, `paplay`, or `aplay`. When an agent calls `voice_alert` (or you run `bb voice-alerts say` / `bb voice-alerts test`), the plugin synthesizes a temporary WAV with local `piper` ONNX on CPU (0 MB idle RAM), wraps it with wake-up silence and optional chime, and plays it in order.

Use `bb voice-alerts status`, `bb voice-alerts test`, `bb voice-alerts chime`, `bb voice-alerts say "<text>"`, `bb voice-alerts mute`, and `bb voice-alerts unmute` to test and control playback.

## Requirements

- Linux workstation with PipeWire (`pw-play`), PulseAudio (`paplay`), or ALSA (`aplay`).
- Local `piper-tts` installation and a Piper `.onnx` voice model (defaults to Russian `ru_RU-ruslan-medium`, configurable to any Piper voice). An installer script is included in the repository.
