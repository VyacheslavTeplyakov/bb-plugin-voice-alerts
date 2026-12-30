import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  access,
  constants,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createChimeOnlyWav, wrapSpeechWav } from "./wav-chime.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_VOICE_DATA_DIR = join(
  homedir(),
  ".local",
  "share",
  "bb-voice-alerts",
);
export const DEFAULT_PIPER_BIN = join(
  DEFAULT_VOICE_DATA_DIR,
  "venv",
  "bin",
  "piper",
);
export const DEFAULT_MODEL_PATH = join(
  DEFAULT_VOICE_DATA_DIR,
  "models",
  "ru_RU-ruslan-medium.onnx",
);

export interface SpeakConfig {
  piperBin: string;
  modelPath: string;
  volume: number;
  lengthScale: number;
  playChime: boolean;
  respectSwayncDnd: boolean;
}

export type AudioItem =
  | {
      kind: "speech";
      text: string;
      source: "tool" | "cli";
      priority: "normal" | "high";
      force?: boolean;
    }
  | {
      kind: "chime";
      source: "idle" | "interaction" | "failure" | "cli";
      priority: "normal" | "high";
      force?: boolean;
    };

export interface SpeechOutcome {
  spoken: boolean;
  reason?: string;
}

export type SpeakExecutor = (
  text: string,
  config: SpeakConfig,
  signal: AbortSignal,
) => Promise<void>;

export type ChimeExecutor = (
  config: SpeakConfig,
  signal: AbortSignal,
) => Promise<void>;

export type DndChecker = (signal: AbortSignal) => Promise<boolean>;

export interface LoggerLike {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export function expandHome(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/")) {
    return join(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function buildAudioEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (!env.XDG_RUNTIME_DIR && typeof process.getuid === "function") {
    env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
  }
  return env;
}

export async function fileIsExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function fileIsReadable(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export async function checkSwayncDnd(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  try {
    const { stdout } = await execFileAsync("swaync-client", ["-D"], {
      timeout: 1500,
      env: buildAudioEnv(),
      signal,
    });
    return stdout.trim().toLowerCase() === "true";
  } catch {
    return false;
  }
}

function runProcess(
  command: string,
  args: string[],
  options: {
    stdin?: string;
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    timeoutMs: number;
  },
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(new Error("aborted"));
      return;
    }

    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        env: options.env,
        stdio: ["pipe", "ignore", "pipe"],
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString("utf8");
    });

    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    };

    const timer = setTimeout(() => {
      killChild();
      reject(new Error(`${command} timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);

    const onAbort = () => {
      clearTimeout(timer);
      killChild();
      reject(new Error("aborted"));
    };

    options.signal.addEventListener("abort", onAbort, { once: true });

    child.once("error", (err) => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      if (options.signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `${command} exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
          ),
        );
      }
    });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin, "utf8");
    } else {
      child.stdin?.end();
    }
  });
}

async function resolveAudioPlayer(): Promise<
  "pw-play" | "paplay" | "aplay" | null
> {
  for (const candidate of ["pw-play", "paplay", "aplay"] as const) {
    try {
      await execFileAsync("which", [candidate], { timeout: 1000 });
      return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

async function playWavFile(
  wavPath: string,
  volume: number,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  const player = await resolveAudioPlayer();
  if (!player) {
    throw new Error("No audio player found (checked pw-play, paplay, aplay)");
  }

  const clampedVolume = Math.max(0.1, Math.min(1.5, volume));
  const playerArgs =
    player === "pw-play"
      ? ["--volume", clampedVolume.toFixed(2), wavPath]
      : player === "paplay"
        ? ["--volume", String(Math.round(clampedVolume * 65536)), wavPath]
        : [wavPath];

  await runProcess(player, playerArgs, {
    env,
    signal,
    timeoutMs: 45_000,
  });
}

export async function playChimeOnly(
  config: SpeakConfig,
  signal: AbortSignal,
): Promise<void> {
  const env = buildAudioEnv();
  const tempDir = await mkdtemp(join(tmpdir(), "bb-voice-chime-"));
  const wavPath = join(tempDir, "chime.wav");

  try {
    await writeFile(wavPath, createChimeOnlyWav());
    if (signal.aborted) return;
    await playWavFile(wavPath, config.volume, env, signal);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function speakWithPiper(
  text: string,
  config: SpeakConfig,
  signal: AbortSignal,
): Promise<void> {
  const piperBin = expandHome(config.piperBin);
  const modelPath = expandHome(config.modelPath);

  if (!(await fileIsExecutable(piperBin))) {
    throw new Error(`Piper binary not found or not executable: ${piperBin}`);
  }
  if (!(await fileIsReadable(modelPath))) {
    throw new Error(`Piper model not found: ${modelPath}`);
  }

  const env = buildAudioEnv();
  const tempDir = await mkdtemp(join(tmpdir(), "bb-voice-alerts-"));
  const wavPath = join(tempDir, "alert.wav");

  try {
    const lengthScale = Math.max(0.5, Math.min(1.8, config.lengthScale));
    await runProcess(
      piperBin,
      [
        "--model",
        modelPath,
        "--length-scale",
        String(lengthScale),
        "--output_file",
        wavPath,
      ],
      {
        stdin: `${text}\n`,
        env,
        signal,
        timeoutMs: 20_000,
      },
    );

    if (signal.aborted) return;

    const rawWav = await readFile(wavPath);
    const wrappedWav = wrapSpeechWav(rawWav, {
      playChime: config.playChime,
    });
    const playbackWavPath = join(tempDir, "alert-ready.wav");
    await writeFile(playbackWavPath, wrappedWav);

    await playWavFile(playbackWavPath, config.volume, env, signal);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

interface QueuedEntry {
  item: AudioItem;
  resolve: (outcome: SpeechOutcome) => void;
}

export interface SpeechQueueOptions {
  getConfig: () => Promise<SpeakConfig>;
  speaker?: SpeakExecutor;
  chimePlayer?: ChimeExecutor;
  checkDnd?: DndChecker;
  logger: LoggerLike;
  maxQueueSize?: number;
  dedupeWindowMs?: number;
  chimeDedupeWindowMs?: number;
  now?: () => number;
}

export class SpeechQueue {
  private readonly queue: QueuedEntry[] = [];
  private readonly getConfig: () => Promise<SpeakConfig>;
  private readonly speaker: SpeakExecutor;
  private readonly chimePlayer: ChimeExecutor;
  private readonly checkDnd: DndChecker;
  private readonly logger: LoggerLike;
  private readonly maxQueueSize: number;
  private readonly dedupeWindowMs: number;
  private readonly chimeDedupeWindowMs: number;
  private readonly now: () => number;
  private readonly controller = new AbortController();

  private processing = false;
  private disposed = false;
  private lastSpokenText = "";
  private lastSpokenAt = 0;
  private lastChimeAt = 0;

  constructor(options: SpeechQueueOptions) {
    this.getConfig = options.getConfig;
    this.speaker = options.speaker ?? speakWithPiper;
    this.chimePlayer = options.chimePlayer ?? playChimeOnly;
    this.checkDnd = options.checkDnd ?? checkSwayncDnd;
    this.logger = options.logger;
    this.maxQueueSize = options.maxQueueSize ?? 8;
    this.dedupeWindowMs = options.dedupeWindowMs ?? 5_000;
    this.chimeDedupeWindowMs = options.chimeDedupeWindowMs ?? 2_000;
    this.now = options.now ?? (() => Date.now());
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  get isSpeaking(): boolean {
    return this.processing;
  }

  enqueue(item: AudioItem): Promise<SpeechOutcome> {
    if (this.disposed) {
      return Promise.resolve({ spoken: false, reason: "disposed" });
    }

    const nowMs = this.now();

    if (item.kind === "speech") {
      const text = item.text.trim();
      if (!text) {
        return Promise.resolve({ spoken: false, reason: "empty" });
      }
      if (
        !item.force &&
        text === this.lastSpokenText &&
        nowMs - this.lastSpokenAt < this.dedupeWindowMs
      ) {
        return Promise.resolve({ spoken: false, reason: "duplicate" });
      }
      item = { ...item, text };
    } else {
      // Collapse burst chimes if one just played or is already queued
      const hasQueuedChime = this.queue.some(
        (entry) => entry.item.kind === "chime",
      );
      if (
        !item.force &&
        (hasQueuedChime || nowMs - this.lastChimeAt < this.chimeDedupeWindowMs)
      ) {
        return Promise.resolve({ spoken: false, reason: "duplicate" });
      }
    }

    // If queue is full, drop the oldest normal-priority chime or speech first
    if (this.queue.length >= this.maxQueueSize) {
      const dropIdx = this.queue.findIndex(
        (entry) =>
          entry.item.kind === "chime" ||
          (entry.item.priority !== "high" && entry.item.source !== "cli"),
      );
      if (dropIdx !== -1) {
        const [dropped] = this.queue.splice(dropIdx, 1);
        dropped?.resolve({ spoken: false, reason: "queue_full" });
      } else if (item.priority !== "high" && item.source !== "cli") {
        return Promise.resolve({ spoken: false, reason: "queue_full" });
      }
    }

    return new Promise((resolve) => {
      const entry: QueuedEntry = { item, resolve };
      if (item.priority === "high") {
        const insertIdx = this.queue.findIndex(
          (queued) => queued.item.priority !== "high",
        );
        if (insertIdx === -1) {
          this.queue.push(entry);
        } else {
          this.queue.splice(insertIdx, 0, entry);
        }
      } else {
        this.queue.push(entry);
      }

      void this.drain();
    });
  }

  dispose(): void {
    this.disposed = true;
    this.controller.abort();
    while (this.queue.length > 0) {
      const entry = this.queue.shift();
      entry?.resolve({ spoken: false, reason: "disposed" });
    }
  }

  private async drain(): Promise<void> {
    if (this.processing || this.disposed) return;
    this.processing = true;

    try {
      while (!this.disposed && this.queue.length > 0) {
        const next = this.queue.shift();
        if (!next) break;

        try {
          const config = await this.getConfig();
          if (!next.item.force && config.respectSwayncDnd) {
            const dnd = await this.checkDnd(this.controller.signal);
            if (dnd) {
              this.logger.debug(
                `Skipped ${next.item.kind} alert (swaync DND active): ${next.item.source}`,
              );
              next.resolve({ spoken: false, reason: "dnd" });
              continue;
            }
          }

          if (next.item.kind === "chime") {
            await this.chimePlayer(config, this.controller.signal);
            this.lastChimeAt = this.now();
            next.resolve({ spoken: true });
          } else {
            await this.speaker(next.item.text, config, this.controller.signal);
            this.lastSpokenText = next.item.text;
            this.lastSpokenAt = this.now();
            if (config.playChime) {
              this.lastChimeAt = this.lastSpokenAt;
            }
            next.resolve({ spoken: true });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!this.disposed) {
            this.logger.warn(`Voice alert playback failed: ${message}`);
          }
          next.resolve({ spoken: false, reason: message });
        }
      }
    } finally {
      this.processing = false;
    }
  }
}
