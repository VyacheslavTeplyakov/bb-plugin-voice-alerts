import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { sanitizeSpeechText } from "./speech-text.js";
import {
  DEFAULT_MODEL_PATH,
  DEFAULT_PIPER_BIN,
  SpeechQueue,
  checkSwayncDnd,
  expandHome,
  fileIsExecutable,
  fileIsReadable,
  type ChimeExecutor,
  type DndChecker,
  type SpeakExecutor,
} from "./tts-runner.js";

const KV_MUTED_THREADS = "muted_threads";

export interface VoiceAlertsPluginDeps {
  speaker?: SpeakExecutor;
  chimePlayer?: ChimeExecutor;
  checkDnd?: DndChecker;
  now?: () => number;
}

export function createVoiceAlertsPlugin(deps: VoiceAlertsPluginDeps = {}) {
  return async function plugin(bb: BbPluginApi) {
    const settings = bb.settings.define({
      enabled: {
        type: "boolean",
        label: "Enable voice alerts",
        default: true,
      },
      chimeOnIdle: {
        type: "select",
        label: "Play chime sound when a chat finishes (no voice)",
        options: ["all", "root", "off"],
        experimental_optionLabels: {
          all: "All chats (default)",
          root: "Root chats only",
          off: "Off",
        },
        default: "all",
      },
      playChime: {
        type: "boolean",
        label: "Play a short chime before spoken voice alerts",
        default: true,
      },
      respectSwayncDnd: {
        type: "boolean",
        label: "Stay silent when swaync Do Not Disturb is active",
        default: true,
      },
      piperBin: {
        type: "string",
        label: "Piper binary path",
        default: DEFAULT_PIPER_BIN,
      },
      modelPath: {
        type: "string",
        label: "Piper ONNX model path",
        default: DEFAULT_MODEL_PATH,
      },
      volume: {
        type: "number",
        label: "Playback volume (0.1 - 1.5)",
        experimental_schema: z.number().min(0.1).max(1.5),
        default: 0.9,
      },
      lengthScale: {
        type: "number",
        label: "Speech pacing (0.5 faster - 1.5 slower)",
        experimental_schema: z.number().min(0.5).max(1.5),
        default: 1.0,
      },
      maxChars: {
        type: "number",
        label: "Maximum spoken characters per alert",
        experimental_schema: z.number().int().min(40).max(500),
        default: 220,
      },
    });

    const announcedThisTurn = new Set<string>();
    const mutedThreads = new Set<string>(
      (await bb.storage.kv.get<string[]>(KV_MUTED_THREADS)) ?? [],
    );

    async function saveMutedThreads(): Promise<void> {
      await bb.storage.kv.set(KV_MUTED_THREADS, Array.from(mutedThreads));
    }

    const queue = new SpeechQueue({
      getConfig: async () => {
        const current = await settings.get();
        return {
          piperBin: current.piperBin,
          modelPath: current.modelPath,
          volume: current.volume,
          lengthScale: current.lengthScale,
          playChime: current.playChime,
          respectSwayncDnd: current.respectSwayncDnd,
        };
      },
      speaker: deps.speaker,
      chimePlayer: deps.chimePlayer,
      checkDnd: deps.checkDnd,
      logger: bb.log,
      now: deps.now,
    });

    bb.onDispose(() => {
      queue.dispose();
    });

    // Track per-turn explicit voice calls so we don't chime immediately after speaking.
    bb.events.on("thread.active", ({ thread }) => {
      announcedThisTurn.delete(thread.id);
    });

    // Sound-only chime ("трунь") on task completion — NEVER automatic speech.
    bb.events.on("thread.idle", async ({ thread }) => {
      const current = await settings.get();
      if (!current.enabled || current.chimeOnIdle === "off") return;
      if (thread.archivedAt !== null) return;
      if (thread.originPluginId === "side-chat") return;
      if (current.chimeOnIdle === "root" && thread.parentThreadId !== null) {
        return;
      }
      if (mutedThreads.has(thread.id)) return;
      if (announcedThisTurn.has(thread.id)) return;

      await queue.enqueue({
        kind: "chime",
        source: "idle",
        priority: "normal",
      });
    });

    // Subtle chime-only cue on pending interactions / failures (no automatic voice).
    bb.events.on("interaction.pending", async ({ thread }) => {
      const current = await settings.get();
      if (!current.enabled || current.chimeOnIdle === "off") return;
      if (mutedThreads.has(thread.id)) return;
      if (announcedThisTurn.has(thread.id)) return;

      await queue.enqueue({
        kind: "chime",
        source: "interaction",
        priority: "high",
      });
    });

    bb.events.on("thread.failed", async ({ thread }) => {
      const current = await settings.get();
      if (!current.enabled || current.chimeOnIdle === "off") return;
      if (mutedThreads.has(thread.id)) return;
      if (announcedThisTurn.has(thread.id)) return;

      await queue.enqueue({
        kind: "chime",
        source: "failure",
        priority: "high",
      });
    });

    // Explicit agent tool: ONLY the agent decides when to speak aloud.
    bb.agents.registerTool({
      name: "voice_alert",
      description:
        "Speak a short Russian voice alert to the user via local Piper TTS. Automatic voice announcements are disabled (completed tasks only play a subtle chime), so YOU decide when to speak: call this when the user's whole task is genuinely done, when you need their decision/answer/help, or when you hit a blocker requiring manual intervention. Do NOT call when handing off or waiting on other threads/subagents.",
      experimental_alwaysListed: true,
      presentation: {
        label: {
          pending: "Озвучиваю уведомление",
          completed: "Озвучил уведомление",
        },
      },
      parameters: z.object({
        message: z
          .string()
          .min(1)
          .max(280)
          .describe(
            "Short, natural Russian phrase (1-2 sentences, no code/paths/URLs) stating what is done or what decision/help is needed.",
          ),
        priority: z
          .enum(["normal", "high"])
          .optional()
          .describe(
            "Use 'high' for blocking questions, approvals, or urgent errors; defaults to 'normal'.",
          ),
      }),
      async execute({ message, priority }, { threadId }) {
        const current = await settings.get();
        if (!current.enabled) {
          return "Voice alerts are currently disabled.";
        }
        if (threadId && mutedThreads.has(threadId)) {
          return "Voice alerts are muted for this thread.";
        }

        const sanitized = sanitizeSpeechText(message, current.maxChars);
        if (!sanitized) {
          return "Skipped: message contained no speakable text.";
        }

        if (threadId) {
          announcedThisTurn.add(threadId);
        }

        const outcome = await queue.enqueue({
          kind: "speech",
          text: sanitized,
          source: "tool",
          priority: priority ?? "normal",
        });

        if (outcome.spoken) {
          return `Spoken: "${sanitized}"`;
        }
        return `Not spoken (${outcome.reason ?? "skipped"}).`;
      },
    });

    // Standing guidance injected into agent sessions so agents reliably know
    // when to call `voice_alert` and when to stay silent.
    bb.agents.contributeInstructions(() => {
      return [
        "Automatic voice announcements are disabled (finishing a turn only plays a subtle chime).",
        "You have the `voice_alert` tool to speak a short Russian message directly to the user on their workstation.",
        "Call `voice_alert` ONLY when the user's attention is genuinely needed: (1) you truly finished the user's task and it is ready for review, (2) you need their decision, answer, or help, or (3) you hit a blocker that requires manual intervention.",
        "Do NOT call `voice_alert` when delegating work to another thread/subagent, waiting on child tasks, or completing an intermediate step that is not yet ready for the user.",
        "Keep `message` to 1-2 short natural Russian sentences without code, file paths, or URLs.",
      ].join(" ");
    });

    // CLI: `bb voice-alerts <say|test|chime|status|mute|unmute>`
    bb.cli.register(
      defineCli({
        name: "voice-alerts",
        summary: "Speak and manage local Russian Piper TTS voice alerts",
        commands: {
          say: cliCommand({
            summary: "Speak a custom Russian phrase immediately",
            positionals: [
              {
                name: "text",
                description: "Phrase to speak aloud",
                required: true,
              },
            ],
            options: {
              force: {
                type: "boolean",
                description: "Ignore swaync DND and deduplication",
              },
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON",
              },
            },
            async run(input) {
              const current = await settings.get();
              const sanitized = sanitizeSpeechText(
                input.positionals.text,
                current.maxChars,
              );
              if (!sanitized) {
                throw new PluginCliError("No speakable text after sanitizing.", {
                  code: "empty_text",
                });
              }

              const outcome = await queue.enqueue({
                kind: "speech",
                text: sanitized,
                source: "cli",
                priority: "high",
                force: Boolean(input.options.force),
              });

              if (input.options.json) {
                return {
                  exitCode: outcome.spoken ? 0 : 1,
                  stdout: JSON.stringify({ ...outcome, text: sanitized }),
                };
              }

              if (!outcome.spoken) {
                return {
                  exitCode: 1,
                  stderr: `Not spoken: ${outcome.reason ?? "unknown error"}`,
                };
              }

              return {
                exitCode: 0,
                stdout: `Spoken: ${sanitized}`,
              };
            },
          }),
          chime: cliCommand({
            summary: "Play the short notification chime without speech",
            options: {
              force: {
                type: "boolean",
                description: "Ignore swaync DND and deduplication",
              },
            },
            async run(input) {
              const outcome = await queue.enqueue({
                kind: "chime",
                source: "cli",
                priority: "high",
                force: Boolean(input.options.force),
              });
              if (!outcome.spoken) {
                return {
                  exitCode: 1,
                  stderr: `Chime failed: ${outcome.reason ?? "unknown error"}`,
                };
              }
              return { exitCode: 0, stdout: "OK: chime played." };
            },
          }),
          test: cliCommand({
            summary: "Play a Russian test voice alert using Piper",
            options: {
              force: {
                type: "boolean",
                description: "Ignore swaync DND",
              },
            },
            async run(input) {
              const text =
                "Проверка голосовых уведомлений БиБи. Руслан на связи, всё работает отлично.";
              const outcome = await queue.enqueue({
                kind: "speech",
                text,
                source: "cli",
                priority: "high",
                force: Boolean(input.options.force),
              });
              if (!outcome.spoken) {
                return {
                  exitCode: 1,
                  stderr: `Voice test failed: ${outcome.reason ?? "unknown error"}`,
                };
              }
              return { exitCode: 0, stdout: `OK: ${text}` };
            },
          }),
          status: cliCommand({
            summary: "Show voice alerts status, Piper paths, and DND state",
            options: {
              json: {
                type: "boolean",
                description: "Emit machine-readable JSON",
              },
            },
            async run(input) {
              const current = await settings.get();
              const piperPath = expandHome(current.piperBin);
              const modelPath = expandHome(current.modelPath);
              const [piperOk, modelOk, dnd] = await Promise.all([
                fileIsExecutable(piperPath),
                fileIsReadable(modelPath),
                (deps.checkDnd ?? checkSwayncDnd)(new AbortController().signal),
              ]);

              const summary = {
                enabled: current.enabled,
                voiceMode: "agent-tool-only",
                chimeOnIdle: current.chimeOnIdle,
                playChimeBeforeVoice: current.playChime,
                respectSwayncDnd: current.respectSwayncDnd,
                swayncDndActive: dnd,
                piperBin: piperPath,
                piperBinReady: piperOk,
                modelPath,
                modelReady: modelOk,
                volume: current.volume,
                lengthScale: current.lengthScale,
                queuePending: queue.pendingCount,
                speaking: queue.isSpeaking,
                mutedThreads: Array.from(mutedThreads),
              };

              if (input.options.json) {
                return { exitCode: 0, stdout: JSON.stringify(summary, null, 2) };
              }

              const lines = [
                `Enabled: ${summary.enabled} (voice: ${summary.voiceMode}, chimeOnIdle: ${summary.chimeOnIdle})`,
                `Respect swaync DND: ${summary.respectSwayncDnd} (active now: ${summary.swayncDndActive})`,
                `Piper binary: ${summary.piperBin} (${summary.piperBinReady ? "ok" : "missing"})`,
                `Model: ${summary.modelPath} (${summary.modelReady ? "ok" : "missing"})`,
                `Volume: ${summary.volume}, pacing: ${summary.lengthScale}, chime before voice: ${summary.playChimeBeforeVoice}`,
                `Queue: ${summary.queuePending} pending, speaking=${summary.speaking}`,
                `Muted threads: ${summary.mutedThreads.length ? summary.mutedThreads.join(", ") : "none"}`,
              ];
              return { exitCode: 0, stdout: lines.join("\n") };
            },
          }),
          mute: cliCommand({
            summary: "Mute voice alerts globally or for a single thread",
            options: {
              thread: {
                type: "string",
                description: "Thread ID to mute (omit to disable globally)",
              },
            },
            async run(input) {
              if (input.options.thread) {
                mutedThreads.add(input.options.thread);
                await saveMutedThreads();
                return {
                  exitCode: 0,
                  stdout: `Muted voice alerts for thread ${input.options.thread}.`,
                };
              }
              await settings.experimental_set({ enabled: false });
              return { exitCode: 0, stdout: "Voice alerts disabled globally." };
            },
          }),
          unmute: cliCommand({
            summary: "Unmute voice alerts globally or for a single thread",
            options: {
              thread: {
                type: "string",
                description: "Thread ID to unmute (omit to enable globally)",
              },
            },
            async run(input) {
              if (input.options.thread) {
                mutedThreads.delete(input.options.thread);
                await saveMutedThreads();
                return {
                  exitCode: 0,
                  stdout: `Unmuted voice alerts for thread ${input.options.thread}.`,
                };
              }
              await settings.experimental_set({ enabled: true });
              return { exitCode: 0, stdout: "Voice alerts enabled globally." };
            },
          }),
        },
      }),
    );
  };
}

export default createVoiceAlertsPlugin();
