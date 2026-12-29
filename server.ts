import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  formatInteractionAnnouncement,
  formatThreadFailedAnnouncement,
  formatThreadIdleAnnouncement,
  sanitizeSpeechText,
  shouldSpeakIdleThread,
} from "./speech-text.js";
import {
  DEFAULT_MODEL_PATH,
  DEFAULT_PIPER_BIN,
  SpeechQueue,
  checkSwayncDnd,
  expandHome,
  fileIsExecutable,
  fileIsReadable,
  type DndChecker,
  type SpeakExecutor,
} from "./tts-runner.js";

const KV_MUTED_THREADS = "muted_threads";

export interface VoiceAlertsPluginDeps {
  speaker?: SpeakExecutor;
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
      speakRootIdle: {
        type: "boolean",
        label: "Speak when root chats finish (no parent thread)",
        default: true,
      },
      speakInteractions: {
        type: "boolean",
        label: "Speak on questions and approval prompts",
        default: true,
      },
      speakFailures: {
        type: "boolean",
        label: "Speak when a thread fails",
        default: true,
      },
      respectSwayncDnd: {
        type: "boolean",
        label: "Stay silent when swaync Do Not Disturb is active",
        default: true,
      },
      playChime: {
        type: "boolean",
        label: "Play a short chime before speaking (prevents audio clip)",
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
      checkDnd: deps.checkDnd,
      logger: bb.log,
      now: deps.now,
    });

    bb.onDispose(() => {
      queue.dispose();
    });

    // Clear per-turn announcement tracking whenever a thread starts a new turn.
    bb.events.on("thread.active", ({ thread }) => {
      announcedThisTurn.delete(thread.id);
    });

    // Cancel any queued automatic alert if the user already opened the thread.
    bb.events.on("experimental_thread.read", ({ thread }) => {
      const removed = queue.cancelQueuedForThread(thread.id);
      if (removed > 0) {
        bb.log.debug(
          `Cancelled ${removed} queued voice alert(s) after thread ${thread.id} was read`,
        );
      }
    });

    // Always speak actionable user interactions (questions, approvals, forms).
    bb.events.on("interaction.pending", async ({ thread, interaction }) => {
      const current = await settings.get();
      if (!current.enabled || !current.speakInteractions) return;
      if (mutedThreads.has(thread.id)) return;

      const text = sanitizeSpeechText(
        formatInteractionAnnouncement(thread, interaction),
        current.maxChars,
      );
      if (!text) return;

      announcedThisTurn.add(thread.id);
      await queue.enqueue({
        text,
        threadId: thread.id,
        source: "interaction",
        priority: "high",
      });
    });

    // Speak when a thread fails.
    bb.events.on("thread.failed", async ({ thread }) => {
      const current = await settings.get();
      if (!current.enabled || !current.speakFailures) return;
      if (mutedThreads.has(thread.id)) return;

      const text = sanitizeSpeechText(
        formatThreadFailedAnnouncement(thread),
        current.maxChars,
      );
      if (!text) return;

      announcedThisTurn.add(thread.id);
      await queue.enqueue({
        text,
        threadId: thread.id,
        source: "failure",
        priority: "high",
      });
    });

    // Speak when a root thread (no parentThreadId) completes without already
    // having announced itself via `voice_alert` or `interaction.pending`.
    bb.events.on("thread.idle", async ({ thread }) => {
      const current = await settings.get();
      if (
        !shouldSpeakIdleThread(thread, {
          enabled: current.enabled,
          speakRootIdle: current.speakRootIdle,
          mutedThreadIds: mutedThreads,
          announcedThisTurnThreadIds: announcedThisTurn,
        })
      ) {
        return;
      }

      const text = sanitizeSpeechText(
        formatThreadIdleAnnouncement(thread),
        current.maxChars,
      );
      if (!text) return;

      await queue.enqueue({
        text,
        threadId: thread.id,
        source: "idle",
        priority: "normal",
      });
    });

    // Explicit agent tool so agents can speak a short, meaningful Russian update
    // when human attention or a decision is genuinely required.
    bb.agents.registerTool({
      name: "voice_alert",
      description:
        "Speak a short Russian voice alert to the user through local Piper TTS. Use ONLY when the user's attention, decision, or review is actually needed (not for intermediate handoffs to another thread).",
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
            "Short, natural Russian phrase (1-2 sentences, no code/paths/URLs) telling the user what finished or what decision is needed.",
          ),
        priority: z
          .enum(["normal", "high"])
          .optional()
          .describe(
            "Use 'high' for blocking decisions or urgent errors; defaults to 'normal'.",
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
          text: sanitized,
          threadId,
          source: "tool",
          priority: priority ?? "normal",
        });

        if (outcome.spoken) {
          return `Spoken: "${sanitized}"`;
        }
        return `Not spoken (${outcome.reason ?? "skipped"}).`;
      },
    });

    // Concise live instruction guiding agents when to speak vs stay quiet.
    bb.agents.contributeInstructions(() => {
      return [
        "You have the `voice_alert` tool to speak a short Russian voice message directly to the user on their workstation.",
        "Call `voice_alert` ONLY when the user genuinely needs to step in: a major task is finished and ready for their review, you need a decision, or you hit a blocker.",
        "Keep `message` to 1-2 short natural Russian sentences without code, file paths, or URLs. Do NOT call `voice_alert` for routine intermediate steps or handoffs to another thread/agent.",
      ].join(" ");
    });

    // CLI: `bb voice-alerts <say|test|status|mute|unmute>`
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
                speakRootIdle: current.speakRootIdle,
                speakInteractions: current.speakInteractions,
                speakFailures: current.speakFailures,
                respectSwayncDnd: current.respectSwayncDnd,
                swayncDndActive: dnd,
                piperBin: piperPath,
                piperBinReady: piperOk,
                modelPath,
                modelReady: modelOk,
                volume: current.volume,
                lengthScale: current.lengthScale,
                playChime: current.playChime,
                queuePending: queue.pendingCount,
                speaking: queue.isSpeaking,
                mutedThreads: Array.from(mutedThreads),
              };

              if (input.options.json) {
                return { exitCode: 0, stdout: JSON.stringify(summary, null, 2) };
              }

              const lines = [
                `Enabled: ${summary.enabled}`,
                `Root chat idle alerts: ${summary.speakRootIdle}`,
                `Interaction alerts: ${summary.speakInteractions}`,
                `Failure alerts: ${summary.speakFailures}`,
                `Respect swaync DND: ${summary.respectSwayncDnd} (active now: ${summary.swayncDndActive})`,
                `Piper binary: ${summary.piperBin} (${summary.piperBinReady ? "ok" : "missing"})`,
                `Model: ${summary.modelPath} (${summary.modelReady ? "ok" : "missing"})`,
                `Volume: ${summary.volume}, pacing: ${summary.lengthScale}, chime: ${summary.playChime}`,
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
