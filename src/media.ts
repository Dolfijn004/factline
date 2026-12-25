import { LIMITS } from "./config";
import { formatBytes, formatClock } from "./format";
import type { TranscriptSegment } from "./types";

/** Errors caused by the chosen media file, shown as-is to the user. */
export class MediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaError";
  }
}

export type MediaKind = "audio" | "video";

export function detectMediaKind(file: Blob, filename = ""): MediaKind {
  const type = (file.type || "").toLowerCase();
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("audio/")) return "audio";
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  return ["mp4", "m4v", "mov", "webm", "mkv", "avi", "ogv"].includes(ext) ? "video" : "audio";
}

/** Formats the transcription endpoint accepts directly (audio only). */
const DIRECT_AUDIO_TYPES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/mpeg3",
  "audio/mpga",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/webm",
]);
const DIRECT_AUDIO_EXTS = new Set(["mp3", "mp4", "mpeg", "mpga", "m4a", "wav", "webm"]);

export function canUploadDirectly(file: Blob, filename: string, seconds: number | null): boolean {
  if (seconds === null || seconds > LIMITS.maxAudioSeconds + 0.5) return false;
  if (file.size > LIMITS.maxUploadMb * 1024 * 1024) return false;
  const type = (file.type || "").toLowerCase();
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  return DIRECT_AUDIO_TYPES.has(type) || (type === "" && DIRECT_AUDIO_EXTS.has(ext));
}

/** Read a media file's duration with a hidden <audio>/<video> element. */
export function probeDuration(file: Blob, kind: MediaKind): Promise<number | null> {
  if (typeof document === "undefined") return Promise.resolve(null);
  const url = URL.createObjectURL(file);
  return new Promise<number | null>((resolve) => {
    const node = document.createElement(kind === "video" ? "video" : "audio");
    node.preload = "metadata";
    let finished = false;
    const finish = (value: number | null) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      node.removeAttribute("src");
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), 8000);
    node.addEventListener("loadedmetadata", () => {
      const duration = node.duration;
      finish(Number.isFinite(duration) && duration > 0 ? duration : null);
    });
    node.addEventListener("error", () => finish(null));
    node.src = url;
  });
}

/** Average all channels into one mono track. */
export function mixToMono(buffer: AudioBuffer): Float32Array {
  const channels = buffer.numberOfChannels;
  if (channels <= 1) return buffer.getChannelData(0);
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) mono[i] += data[i];
  }
  for (let i = 0; i < mono.length; i++) mono[i] /= channels;
  return mono;
}

/** Simple box-filter downsampling to the target rate. Never upsamples. */
export function downsampleMono(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate <= toRate) return input;
  const ratio = fromRate / toRate;
  const length = Math.floor(input.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / (end - start);
  }
  return out;
}

/** Encode mono float samples as a 16-bit PCM WAV blob. */
export function encodeWavMono(samples: Float32Array, sampleRate: number): Blob {
  const bytesPerSample = 2;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(sample < 0 ? sample * 0x8000 : sample * 0x7fff), true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/** Decode any browser-supported audio/video file and return 16 kHz mono WAV. */
export async function decodeAudioToWav(
  file: Blob,
): Promise<{ blob: Blob; seconds: number }> {
  if (typeof window === "undefined") {
    throw new MediaError("Audio conversion only runs in the browser.");
  }
  const AudioCtor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) {
    throw new MediaError(
      "This browser cannot decode audio. Try MP3, M4A or WAV, or paste a transcript.",
    );
  }
  let context: AudioContext | null = null;
  try {
    try {
      context = new AudioCtor({ sampleRate: 16000 });
    } catch {
      context = new AudioCtor();
    }
    const data = await file.arrayBuffer();
    let decoded: AudioBuffer;
    try {
      decoded = await context.decodeAudioData(data);
    } catch {
      throw new MediaError(
        "Could not read audio from this file in your browser. Try MP3, M4A, WAV or WebM, or paste the transcript instead.",
      );
    }
    const seconds = decoded.duration;
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new MediaError("This file has no readable audio. Try another file or paste the transcript.");
    }
    if (seconds > LIMITS.maxAudioSeconds + 0.5) {
      throw new MediaError(
        `This clip is ${formatClock(seconds)} long. The limit is ${formatClock(LIMITS.maxAudioSeconds)}. Trim it or paste a transcript.`,
      );
    }
    let samples = mixToMono(decoded);
    if (decoded.sampleRate !== 16000) {
      samples = downsampleMono(samples, decoded.sampleRate, 16000);
    }
    return { blob: encodeWavMono(samples, 16000), seconds };
  } finally {
    try {
      await context?.close();
    } catch {
      // Closing a failed context is best effort.
    }
  }
}

export interface PreparedAudio {
  blob: Blob;
  filename: string;
  seconds: number;
  converted: boolean;
}

/**
 * Prepare an upload for the transcription endpoint.
 * Audio in a supported format goes as-is; video (and other audio) is decoded
 * locally to 16 kHz mono WAV so only audio ever leaves the browser.
 */
export async function prepareAudioForUpload(
  file: Blob,
  filename: string,
  mediaKind: MediaKind,
  durationSec: number | null,
): Promise<PreparedAudio> {
  if (file.size === 0) throw new MediaError("This file is empty. Choose another file.");
  if (file.size > LIMITS.maxMediaMb * 1024 * 1024) {
    throw new MediaError(
      `This file is ${formatBytes(file.size)}. The limit is ${LIMITS.maxMediaMb} MB. Choose a shorter clip.`,
    );
  }
  if (durationSec !== null && durationSec > LIMITS.maxAudioSeconds + 0.5) {
    throw new MediaError(
      `This clip is ${formatClock(durationSec)} long. The limit is ${formatClock(LIMITS.maxAudioSeconds)}. Trim it or paste a transcript.`,
    );
  }
  if (mediaKind === "audio" && canUploadDirectly(file, filename, durationSec)) {
    return { blob: file, filename, seconds: durationSec as number, converted: false };
  }
  const { blob, seconds } = await decodeAudioToWav(file);
  return { blob, filename: "audio.wav", seconds, converted: true };
}

/** Build "[mm:ss] text" lines for the claim extractor. */
export function formatTranscriptForModel(text: string, segments?: TranscriptSegment[]): string {
  if (!segments || segments.length === 0) return text.trim();
  if (segments.length === 1 && segments[0].start <= 0.01) return text.trim() || segments[0].text.trim();
  return segments
    .map((segment) => `[${formatClock(segment.start)}] ${segment.text.trim()}`)
    .filter((line) => !/^\[[\d:]+\]\s*$/.test(line))
    .join("\n");
}

/** Cut a long timestamped transcript on a line boundary. */
export function cutAtLine(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastBreak = slice.lastIndexOf("\n");
  return (lastBreak > maxChars * 0.6 ? slice.slice(0, lastBreak) : slice).trimEnd();
}

/** Check that a quote's words are in the transcript, ignoring timestamps, case, punctuation and line breaks. */
export function isQuoteInTranscript(transcript: string, quote: string): boolean {
  const normalize = (text: string) =>
    text
      .replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, " ")
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
      .trim();
  const needle = normalize(quote);
  return needle !== "" && normalize(transcript).includes(needle);
}

/** Find the timestamp line that contains the start of a quote. */
export function findTimestampInTranscript(transcript: string, quote: string): string | null {
  const lines = transcript
    .split(/\r?\n/)
    .filter((line) => /^\[\d{1,2}:\d{2}(?::\d{2})?\]/.test(line));
  if (lines.length === 0) return null;
  const words = quote
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
  if (words.length < 3) return null;
  const needle = words.join(" ");
  for (const line of lines) {
    const marker = line.match(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]/);
    const normalized = line
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ");
    if (marker && normalized.includes(needle)) return marker[1];
  }
  return null;
}
