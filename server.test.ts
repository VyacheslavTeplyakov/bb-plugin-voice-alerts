import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createVoiceAlertsPlugin } from "./server.js";
import { sanitizeSpeechText } from "./speech-text.js";
import { encodePcmWav, parsePcmWav, wrapSpeechWav } from "./wav-chime.js";

const packageRoot = dirname(fileURLToPath(import.meta.url));

function makeQuestionInteraction(threadId: string, prompt: string) {
  return {
    id: "int_1",
    threadId,
    turnId: "turn_1",
    providerId: "codex",
    providerRequestId: "req_1",
    providerThreadId: "pth_1",
    status: "pending" as const,
    statusReason: null,
    createdAt: Date.now(),
    resolvedAt: null,
    resolution: null,
    payload: {
      kind: "user_question" as const,
      questions: [
        {
          id: "q1",
          prompt,
          required: true,
          multiSelect: false,
          allowFreeText: true,
        },
      ],
    },
  };
}

describe("sanitizeSpeechText", () => {
  it("strips code blocks, urls, paths, thread mentions, and markdown", () => {
    const raw = [
      "## Готово!",
      "Я обновил [модуль](https://example.com/pr/1) в `/home/slava/code/app/server.ts`.",
      "```ts\nconst x = 1;\n```",
      "Подробности в @thread:thr_abc123#msg=5 — **проверь пожалуйста**.",
    ].join("\n");

    const cleaned = sanitizeSpeechText(raw, 220);
    expect(cleaned).not.toContain("https://");
    expect(cleaned).not.toContain("/home/slava/");
    expect(cleaned).not.toContain("const x = 1");
    expect(cleaned).not.toContain("@thread:");
    expect(cleaned).not.toContain("**");
    expect(cleaned).toContain("Готово!");
    expect(cleaned).toContain("модуль");
    expect(cleaned).toContain("проверь пожалуйста");
  });

  it("truncates long text cleanly at sentence boundary", () => {
    const raw =
      "Первая короткая фраза готова. Вторая длинная фраза продолжает рассказывать детали, которые уже не помещаются в лимит озвучки для голосового движка.";
    const cleaned = sanitizeSpeechText(raw, 55);
    expect(cleaned).toBe("Первая короткая фраза готова.");
  });
});

describe("bb-plugin-voice-alerts", () => {
  it("speaks for root thread idle and skips child threads", async () => {
    const spoken: string[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-alerts",
    });

    await createVoiceAlertsPlugin({
      speaker: async (text) => {
        spoken.push(text);
      },
      checkDnd: async () => false,
    })(bb);

    // Child thread must NOT speak on idle
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_child",
        title: "Внутренний воркер",
        parentThreadId: "thr_root",
      }),
      lastAssistantText: "Передал результат родителю",
    });
    expect(spoken).toEqual([]);

    // Root thread (no parent) MUST speak on idle
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_root",
        title: "Сборка релиза",
        parentThreadId: null,
      }),
      lastAssistantText: "Всё готово",
    });
    expect(spoken).toEqual(["Чат «Сборка релиза» завершил работу."]);

    await harness.lifecycle.dispose();
  });

  it("does not double-speak on thread.idle after explicit voice_alert in the same turn", async () => {
    const spoken: string[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-alerts",
    });

    await createVoiceAlertsPlugin({
      speaker: async (text) => {
        spoken.push(text);
      },
      checkDnd: async () => false,
    })(bb);

    const thread = makeThreadResponse({
      id: "thr_1",
      title: "Деплой",
      parentThreadId: null,
    });

    await harness.behavior.emitThreadEvent("thread.active", { thread });
    const toolResult = await harness.behavior.callAgentTool(
      "voice_alert",
      { message: "Собрал релиз, проверь дифф." },
      { threadId: "thr_1" },
    );
    expect(String(toolResult)).toContain("Spoken");

    // Idle in same turn should be skipped
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Готово",
    });
    expect(spoken).toEqual(["Собрал релиз, проверь дифф."]);

    // Next turn clears the per-turn flag, so idle speaks again
    await harness.behavior.emitThreadEvent("thread.active", { thread });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Готово ещё раз",
    });
    expect(spoken).toEqual([
      "Собрал релиз, проверь дифф.",
      "Чат «Деплой» завершил работу.",
    ]);

    await harness.lifecycle.dispose();
  });

  it("speaks on interaction.pending and thread.failed", async () => {
    const spoken: string[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-alerts",
    });

    await createVoiceAlertsPlugin({
      speaker: async (text) => {
        spoken.push(text);
      },
      checkDnd: async () => false,
    })(bb);

    const childThread = makeThreadResponse({
      id: "thr_child_q",
      title: "Миграция базы",
      parentThreadId: "thr_parent",
    });

    await harness.behavior.emitThreadEvent("interaction.pending", {
      thread: childThread,
      interaction: makeQuestionInteraction(
        childThread.id,
        "Выбери движок озвучки",
      ),
    });

    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({
        id: "thr_err",
        title: "Тесты API",
        parentThreadId: null,
      }),
      error: "boom",
    });

    expect(spoken[0]).toContain("Миграция базы");
    expect(spoken[0]).toContain("Выбери движок озвучки");
    expect(spoken[1]).toBe("В чате «Тесты API» произошла ошибка.");

    await harness.lifecycle.dispose();
  });

  it("respects swaync DND unless forced via CLI, and supports per-thread mute", async () => {
    const spoken: string[] = [];
    let dnd = true;
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-alerts",
    });

    await createVoiceAlertsPlugin({
      speaker: async (text) => {
        spoken.push(text);
      },
      checkDnd: async () => dnd,
    })(bb);

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_dnd",
        title: "Тихий чат",
        parentThreadId: null,
      }),
      lastAssistantText: "done",
    });
    expect(spoken).toEqual([]);

    const forced = await harness.behavior.runCli([
      "say",
      "Срочная проверка",
      "--force",
    ]);
    expect(forced.exitCode).toBe(0);
    expect(spoken).toEqual(["Срочная проверка"]);

    // Turn DND off and mute a specific thread
    dnd = false;
    const muteRes = await harness.behavior.runCli([
      "mute",
      "--thread",
      "thr_muted",
    ]);
    expect(muteRes.exitCode).toBe(0);

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_muted",
        title: "Замьюченный",
        parentThreadId: null,
      }),
      lastAssistantText: "done",
    });
    expect(spoken).toEqual(["Срочная проверка"]);

    await harness.lifecycle.dispose();
  });

  it("cancels queued automatic alerts when thread is read", async () => {
    const spoken: string[] = [];
    let releaseFirst!: () => void;
    let calls = 0;

    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-alerts",
    });

    await createVoiceAlertsPlugin({
      speaker: async (text) => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        spoken.push(text);
      },
      checkDnd: async () => false,
    })(bb);

    const firstIdle = harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_a",
        title: "Первый",
        parentThreadId: null,
      }),
      lastAssistantText: "done",
    });
    const secondIdle = harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_b",
        title: "Второй",
        parentThreadId: null,
      }),
      lastAssistantText: "done",
    });

    // Wait a tick so first is actively speaking and second is queued
    await new Promise((r) => setTimeout(r, 15));

    await harness.behavior.emitThreadEvent("experimental_thread.read", {
      thread: makeThreadResponse({
        id: "thr_b",
        title: "Второй",
        parentThreadId: null,
      }),
    });

    releaseFirst();
    await Promise.all([firstIdle, secondIdle]);

    expect(spoken).toEqual(["Чат «Первый» завершил работу."]);
    await harness.lifecycle.dispose();
  });

  it("uses only public SDK imports", async () => {
    const scan = await experimental_scanPublicSdkOnly(packageRoot, {
      allow: [/^vitest(\/.*)?$/],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });
});

describe("wrapSpeechWav", () => {
  it("prepends wake-up silence and chime cleanly onto a 16-bit PCM WAV", () => {
    const sampleRate = 22050;
    const speechSamples = Buffer.alloc(sampleRate * 2); // 1 second of PCM
    speechSamples.writeInt16LE(12345, 0);

    const inputWav = encodePcmWav({
      sampleRate,
      numChannels: 1,
      bitsPerSample: 16,
      pcmData: speechSamples,
    });

    const withChime = parsePcmWav(wrapSpeechWav(inputWav, { playChime: true }));
    const withoutChime = parsePcmWav(
      wrapSpeechWav(inputWav, { playChime: false }),
    );

    expect(withChime.sampleRate).toBe(sampleRate);
    expect(withChime.pcmData.length).toBeGreaterThan(
      withoutChime.pcmData.length,
    );
    expect(withoutChime.pcmData.length).toBeGreaterThan(speechSamples.length);

    // First sample in lead-in silence is 0, while chime region has non-zero energy
    expect(withChime.pcmData.readInt16LE(0)).toBe(0);
    const chimeProbeOffset = Math.round(sampleRate * 0.22) * 2;
    let peak = 0;
    for (let o = chimeProbeOffset; o < chimeProbeOffset + 400; o += 2) {
      peak = Math.max(peak, Math.abs(withChime.pcmData.readInt16LE(o)));
    }
    expect(peak).toBeGreaterThan(1000);
  });
});
