export interface ParsedWav {
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
  pcmData: Buffer;
}

/**
 * Parses a standard PCM WAV buffer (supporting arbitrary chunk ordering).
 */
export function parsePcmWav(buffer: Buffer): ParsedWav {
  if (
    buffer.length < 44 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("Invalid WAV header");
  }

  let sampleRate = 0;
  let numChannels = 0;
  let bitsPerSample = 0;
  let audioFormat = 0;
  let pcmData: Buffer | null = null;

  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = Math.min(buffer.length, chunkStart + chunkSize);

    if (chunkId === "fmt " && chunkSize >= 16) {
      audioFormat = buffer.readUInt16LE(chunkStart);
      numChannels = buffer.readUInt16LE(chunkStart + 2);
      sampleRate = buffer.readUInt32LE(chunkStart + 4);
      bitsPerSample = buffer.readUInt16LE(chunkStart + 14);
    } else if (chunkId === "data") {
      pcmData = buffer.subarray(chunkStart, chunkEnd);
    }

    // Chunks are word-aligned (even byte boundary)
    offset = chunkStart + chunkSize + (chunkSize % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || !pcmData || !sampleRate) {
    throw new Error(
      `Unsupported WAV format (format=${audioFormat}, bits=${bitsPerSample}, rate=${sampleRate})`,
    );
  }

  return { sampleRate, numChannels, bitsPerSample, pcmData };
}

/**
 * Encodes 16-bit PCM samples into a canonical 44-byte-header WAV buffer.
 */
export function encodePcmWav(wav: ParsedWav): Buffer {
  const byteRate =
    (wav.sampleRate * wav.numChannels * wav.bitsPerSample) / 8;
  const blockAlign = (wav.numChannels * wav.bitsPerSample) / 8;
  const dataSize = wav.pcmData.length;
  const out = Buffer.alloc(44 + dataSize);

  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + dataSize, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(wav.numChannels, 22);
  out.writeUInt32LE(wav.sampleRate, 24);
  out.writeUInt32LE(byteRate, 28);
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(wav.bitsPerSample, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(dataSize, 40);
  wav.pcmData.copy(out, 44);

  return out;
}

function makeSilencePcm(
  durationMs: number,
  sampleRate: number,
  numChannels: number,
): Buffer {
  const frames = Math.max(0, Math.round((sampleRate * durationMs) / 1000));
  return Buffer.alloc(frames * numChannels * 2);
}

/**
 * Generates a soft, warm harmonic bell chime ("дзынь") as 16-bit PCM.
 */
function makeChimePcm(sampleRate: number, numChannels: number): Buffer {
  const durationMs = 240;
  const frames = Math.round((sampleRate * durationMs) / 1000);
  const out = Buffer.alloc(frames * numChannels * 2);

  const twoPi = Math.PI * 2;
  const f1 = 784.0; // G5
  const f2 = 1174.66; // D6 (fifth above, starts slightly later)
  const secondNoteOffsetSec = 0.045;

  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;

    // First bell partial (G5 + subtle octave shimmer)
    const attack1 = Math.min(1, t / 0.006);
    const decay1 = Math.exp(-t * 15);
    let sample =
      attack1 *
      decay1 *
      (0.22 * Math.sin(twoPi * f1 * t) + 0.05 * Math.sin(twoPi * f1 * 2 * t));

    // Second gentle harmonic bell note (D6)
    if (t >= secondNoteOffsetSec) {
      const t2 = t - secondNoteOffsetSec;
      const attack2 = Math.min(1, t2 / 0.006);
      const decay2 = Math.exp(-t2 * 16);
      sample +=
        attack2 *
        decay2 *
        (0.18 * Math.sin(twoPi * f2 * t2) +
          0.04 * Math.sin(twoPi * f2 * 2 * t2));
    }

    // Smooth fade-out over final 15ms to guarantee zero click
    const remaining = (frames - i) / sampleRate;
    if (remaining < 0.015) {
      sample *= Math.max(0, remaining / 0.015);
    }

    const int16 = Math.max(
      -32767,
      Math.min(32767, Math.round(sample * 32767)),
    );
    for (let ch = 0; ch < numChannels; ch += 1) {
      out.writeInt16LE(int16, (i * numChannels + ch) * 2);
    }
  }

  return out;
}

export interface WrapWavOptions {
  playChime: boolean;
  leadInSilenceMs?: number;
  postChimePauseMs?: number;
  tailSilenceMs?: number;
}

/**
 * Prepends DAC wake-up silence, optional chime + pause, and trailing silence
 * to a Piper-generated 16-bit PCM WAV so PipeWire never clips the first syllable.
 */
export function wrapSpeechWav(
  wavBuffer: Buffer,
  options: WrapWavOptions,
): Buffer {
  const parsed = parsePcmWav(wavBuffer);
  const leadInMs = options.leadInSilenceMs ?? 180;
  const postChimeMs = options.postChimePauseMs ?? 140;
  const tailMs = options.tailSilenceMs ?? 80;

  const segments: Buffer[] = [
    makeSilencePcm(leadInMs, parsed.sampleRate, parsed.numChannels),
  ];

  if (options.playChime) {
    segments.push(makeChimePcm(parsed.sampleRate, parsed.numChannels));
    segments.push(
      makeSilencePcm(postChimeMs, parsed.sampleRate, parsed.numChannels),
    );
  }

  segments.push(parsed.pcmData);
  segments.push(makeSilencePcm(tailMs, parsed.sampleRate, parsed.numChannels));

  return encodePcmWav({
    ...parsed,
    pcmData: Buffer.concat(segments),
  });
}

export interface ChimeOnlyWavOptions {
  sampleRate?: number;
  numChannels?: number;
  leadInSilenceMs?: number;
  tailSilenceMs?: number;
}

/**
 * Generates a standalone 16-bit PCM WAV containing DAC wake-up silence,
 * the soft harmonic chime ("трунь"), and a short tail silence.
 */
export function createChimeOnlyWav(
  options: ChimeOnlyWavOptions = {},
): Buffer {
  const sampleRate = options.sampleRate ?? 22050;
  const numChannels = options.numChannels ?? 1;
  const leadInMs = options.leadInSilenceMs ?? 180;
  const tailMs = options.tailSilenceMs ?? 80;

  const pcmData = Buffer.concat([
    makeSilencePcm(leadInMs, sampleRate, numChannels),
    makeChimePcm(sampleRate, numChannels),
    makeSilencePcm(tailMs, sampleRate, numChannels),
  ]);

  return encodePcmWav({
    sampleRate,
    numChannels,
    bitsPerSample: 16,
    pcmData,
  });
}
