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
import {
  createChimeOnlyWav,
  encodePcmWav,
  parsePcmWav,
  wrapSpeechWav,
} from "./wav-chime.js";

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
  it("never speaks automatically on lifecycle events, only plays chime", async () => {
    const spoken: string[] = [];
    let chimes = 0;
    let clock = 10_000;

    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-alerts",
    });

    await createVoiceAlertsPlugin({
      speaker: async (text) => {
        spoken.push(text);
      },
      chimePlayer: async () => {
        chimes += 1;
      },
      checkDnd: async () => false,
      now: () => clock,
    })(bb);

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_root",
        title: "Ведущий чат",
        parentThreadId: null,
      }),
      lastAssistantText: "Передал задачу воркеру",
    });
    expect(spoken).toEqual([]);
    expect(chimes).toBe(1);

    clock += 3_000;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_child",
        title: "Воркер",
        parentThreadId: "thr_root",
      }),
      lastAssistantText: "Сделал часть",
    });
    expect(spoken).toEqual([]);
    expect(chimes).toBe(2);

    clock += 3_000;
    await harness.behavior.emitThreadEvent("interaction.pending", {
      thread: makeThreadResponse({
        id: "thr_q",
        title: "Вопрос",
        parentThreadId: null,
      }),
      interaction: makeQuestionInteraction("thr_q", "Подтверди"),
    });

    clock += 3_000;
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({
        id: "thr_err",
        title: "Ошибка",
        parentThreadId: null,
      }),
      error: "boom",
    });

    expect(spoken).toEqual([]);
    expect(chimes).toBe(4);

    await harness.lifecycle.dispose();
  });

  it("speaks when agent calls voice_alert and suppresses redundant idle chime in the same turn", async () => {
    const spoken: string[] = [];
    let chimes = 0;
    let clock = 10_000;

    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-alerts",
    });

    await createVoiceAlertsPlugin({
      speaker: async (text) => {
        spoken.push(text);
      },
      chimePlayer: async () => {
        chimes += 1;
      },
      checkDnd: async () => false,
      now: () => clock,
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
    expect(spoken).toEqual(["Собрал релиз, проверь дифф."]);
    expect(chimes).toBe(0);

    // Idle in the same turn does not chime right after speaking
    clock += 5_000;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Готово",
    });
    expect(chimes).toBe(0);

    // Next turn clears per-turn flag so idle chimes normally again
    await harness.behavior.emitThreadEvent("thread.active", { thread });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Передал дальше",
    });
    expect(chimes).toBe(1);
    expect(spoken).toEqual(["Собрал релиз, проверь дифф."]);

    await harness.lifecycle.dispose();
  });

  it("supports chimeOnIdle modes: root and off", async () => {
    let chimes = 0;
    let clock = 10_000;

    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-alerts",
      settings: { chimeOnIdle: "root" },
    });

    await createVoiceAlertsPlugin({
      speaker: async () => {},
      chimePlayer: async () => {
        chimes += 1;
      },
      checkDnd: async () => false,
      now: () => clock,
    })(bb);

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_child",
        title: "Воркер",
        parentThreadId: "thr_root",
      }),
      lastAssistantText: "done",
    });
    expect(chimes).toBe(0);

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_root",
        title: "Корень",
        parentThreadId: null,
      }),
      lastAssistantText: "done",
    });
    expect(chimes).toBe(1);

    await harness.behavior.setSettings({ chimeOnIdle: "off" });
    clock += 5_000;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_root",
        title: "Корень",
        parentThreadId: null,
      }),
      lastAssistantText: "done",
    });
    expect(chimes).toBe(1);

    await harness.lifecycle.dispose();
  });

  it("respects swaync DND unless forced via CLI, and supports per-thread mute", async () => {
    const spoken: string[] = [];
    let chimes = 0;
    let dnd = true;
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-alerts",
    });

    await createVoiceAlertsPlugin({
      speaker: async (text) => {
        spoken.push(text);
      },
      chimePlayer: async () => {
        chimes += 1;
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
    expect(chimes).toBe(0);

    const forced = await harness.behavior.runCli([
      "say",
      "Срочная проверка",
      "--force",
    ]);
    expect(forced.exitCode).toBe(0);
    expect(spoken).toEqual(["Срочная проверка"]);

    const forcedChime = await harness.behavior.runCli(["chime", "--force"]);
    expect(forcedChime.exitCode).toBe(0);
    expect(chimes).toBe(1);

    // Turn DND off and mute a specific thread
    dnd = false;
    const muteRes = await harness.behavior.runCli([
      "mute",
      "--thread",
      "thr_muted",
    ]);
    expect(muteRes.exitCode).toBe(0);

    const mutedTool = await harness.behavior.callAgentTool(
      "voice_alert",
      { message: "Не должно прозвучать" },
      { threadId: "thr_muted" },
    );
    expect(String(mutedTool)).toContain("muted");
    expect(spoken).toEqual(["Срочная проверка"]);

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

describe("wav-chime", () => {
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

    expect(withChime.pcmData.readInt16LE(0)).toBe(0);
    const chimeProbeOffset = Math.round(sampleRate * 0.22) * 2;
    let peak = 0;
    for (let o = chimeProbeOffset; o < chimeProbeOffset + 400; o += 2) {
      peak = Math.max(peak, Math.abs(withChime.pcmData.readInt16LE(o)));
    }
    expect(peak).toBeGreaterThan(1000);
  });

  it("generates a standalone chime-only WAV with wake-up silence", () => {
    const chimeWav = parsePcmWav(createChimeOnlyWav());
    expect(chimeWav.sampleRate).toBe(22050);
    expect(chimeWav.numChannels).toBe(1);
    expect(chimeWav.pcmData.readInt16LE(0)).toBe(0);

    const chimeProbeOffset = Math.round(22050 * 0.22) * 2;
    let peak = 0;
    for (let o = chimeProbeOffset; o < chimeProbeOffset + 400; o += 2) {
      peak = Math.max(peak, Math.abs(chimeWav.pcmData.readInt16LE(o)));
    }
    expect(peak).toBeGreaterThan(1000);
  });
});
