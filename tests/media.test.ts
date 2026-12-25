import { describe, expect, it } from "vitest";
import { ENDPOINTS, LIMITS, MODELS, PRICES } from "../src/config";
import { DEMO_OUTCOME, DEMO_TRANSCRIPT } from "../src/demo";
import {
  cleanInline,
  domainOf,
  formatBytes,
  formatClock,
  formatCount,
  formatUsd,
  normalizeTimestamp,
  roundUpCents,
  safeHttpUrl,
} from "../src/format";
import {
  cutAtLine,
  downsampleMono,
  encodeWavMono,
  findTimestampInTranscript,
  isQuoteInTranscript,
  formatTranscriptForModel,
  mixToMono,
} from "../src/media";

async function readAscii(blob: Blob, start: number, length: number): Promise<string> {
  const bytes = new Uint8Array(await blob.slice(start, start + length).arrayBuffer());
  return String.fromCharCode(...bytes);
}

describe("WAV encoding and resampling", () => {
  it("writes a valid 16-bit mono PCM WAV header and clamped samples", async () => {
    const samples = new Float32Array([-1, 0, 1, 0.5, 2, -2]);
    const blob = encodeWavMono(samples, 16000);
    expect(blob.type).toBe("audio/wav");
    expect(blob.size).toBe(44 + samples.length * 2);

    expect(await readAscii(blob, 0, 4)).toBe("RIFF");
    expect(await readAscii(blob, 8, 4)).toBe("WAVE");
    expect(await readAscii(blob, 12, 4)).toBe("fmt ");
    expect(await readAscii(blob, 36, 4)).toBe("data");

    const view = new DataView(await blob.arrayBuffer());
    expect(view.getUint32(4, true)).toBe(36 + samples.length * 2);
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(28, true)).toBe(32000);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(samples.length * 2);
    expect(view.getInt16(44, true)).toBe(-32768);
    expect(view.getInt16(46, true)).toBe(0);
    expect(view.getInt16(48, true)).toBe(32767);
    expect(view.getInt16(50, true)).toBe(Math.round(0.5 * 0x7fff));
    expect(view.getInt16(52, true)).toBe(32767);
    expect(view.getInt16(54, true)).toBe(-32768);
  });

  it("downsamples by averaging and never upsamples", () => {
    const input = new Float32Array([2, 4, 6, 8]);
    expect(Array.from(downsampleMono(input, 16000, 8000))).toEqual([3, 7]);
    const odd = new Float32Array([1, 1, 1, 1, 1]);
    expect(downsampleMono(odd, 4, 2)).toHaveLength(2);
    expect(downsampleMono(input, 16000, 16000)).toBe(input);
    expect(downsampleMono(input, 8000, 16000)).toBe(input);
  });

  it("mixes channels to mono by averaging", () => {
    const fake = {
      numberOfChannels: 2,
      length: 3,
      getChannelData: (channel: number) =>
        channel === 0 ? new Float32Array([1, 0, -1]) : new Float32Array([0, 1, 1]),
    } as unknown as AudioBuffer;
    const mono = mixToMono(fake);
    expect(Array.from(mono)).toEqual([0.5, 0.5, 0]);
    const single = new Float32Array([0.25]);
    const oneChannel = {
      numberOfChannels: 1,
      length: 1,
      getChannelData: () => single,
    } as unknown as AudioBuffer;
    expect(mixToMono(oneChannel)).toBe(single);
  });
});

describe("transcript helpers", () => {
  it("builds timestamped model input from transcription segments", () => {
    expect(formatTranscriptForModel("  plain text  ")).toBe("plain text");
    expect(
      formatTranscriptForModel("Hello.", [{ start: 0, end: 2, text: "Hello." }]),
    ).toBe("Hello.");
    expect(
      formatTranscriptForModel("Hello. Later.", [
        { start: 0, end: 2, text: "Hello." },
        { start: 65.4, end: 70, text: "Later." },
      ]),
    ).toBe("[00:00] Hello.\n[01:05] Later.");
    expect(
      formatTranscriptForModel("", [
        { start: 3, end: 4, text: " One " },
        { start: 5, end: 6, text: "   " },
        { start: 3661, end: 3662, text: "Long." },
      ]),
    ).toBe("[00:03] One\n[1:01:01] Long.");
  });

  it("cuts long transcripts at a line boundary when possible", () => {
    expect(cutAtLine("short", 10)).toBe("short");
    const lines = "line one is long\nline two is long\nline three is long";
    const cut = cutAtLine(lines, 40);
    expect(cut).toBe("line one is long\nline two is long");
    expect(cutAtLine("a".repeat(50), 10)).toBe("aaaaaaaaaa");
  });

  it("finds the timestamp line that contains a quote", () => {
    const transcript = [
      "[00:10] HOST: The Eiffel Tower is 330 metres tall.",
      "[00:20] HOST: The Great Wall of China is visible from the Moon.",
      "Plain line without a timestamp.",
    ].join("\n");
    expect(
      findTimestampInTranscript(transcript, "the Great Wall of China is visible from the Moon!"),
    ).toBe("00:20");
    expect(findTimestampInTranscript(transcript, "Eiffel Tower is 330 metres tall")).toBe("00:10");
    expect(findTimestampInTranscript(transcript, "Eiffel Tower")).toBeNull();
    expect(findTimestampInTranscript(transcript, "not in the transcript at all")).toBeNull();
    expect(findTimestampInTranscript("no timestamps here at all", "no timestamps here")).toBeNull();
  });

  it("accepts a quote only when its words are in the transcript", () => {
    const transcript = "[00:10] The Eiffel Tower is\n[00:14] 330 metres tall.";
    expect(isQuoteInTranscript(transcript, "the Eiffel Tower is 330 metres tall!")).toBe(true);
    expect(isQuoteInTranscript(transcript, "The Eiffel Tower is 300 metres tall.")).toBe(false);
    expect(isQuoteInTranscript("9:00 is too early.", "10:30 is too early.")).toBe(false);
    expect(isQuoteInTranscript("The plan is now here.", "The plan is nowhere.")).toBe(false);
    expect(isQuoteInTranscript("मैंने खाना खाया", "मैंने खाना खोया")).toBe(false);
    expect(isQuoteInTranscript(transcript, "")).toBe(false);
  });
});

describe("formatting helpers", () => {
  it("formats clocks and normalizes timestamps", () => {
    expect(formatClock(0)).toBe("00:00");
    expect(formatClock(78)).toBe("01:18");
    expect(formatClock(3661)).toBe("1:01:01");
    expect(formatClock(-5)).toBe("00:00");
    expect(formatClock(Number.NaN)).toBe("00:00");

    expect(normalizeTimestamp("00:42")).toBe("00:42");
    expect(normalizeTimestamp("[00:42]")).toBe("00:42");
    expect(normalizeTimestamp("1:05")).toBe("01:05");
    expect(normalizeTimestamp("1:02:03")).toBe("1:02:03");
    expect(normalizeTimestamp(75)).toBe("01:15");
    expect(normalizeTimestamp(0)).toBe("00:00");
    expect(normalizeTimestamp("12:60")).toBeNull();
    expect(normalizeTimestamp("1:2")).toBeNull();
    expect(normalizeTimestamp("-1:00")).toBeNull();
    expect(normalizeTimestamp("soon")).toBeNull();
    expect(normalizeTimestamp(null)).toBeNull();
  });

  it("formats money conservatively", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.07)).toBe("$0.07");
    expect(formatUsd(0.00032)).toBe("$0.0003");
    expect(formatUsd(Number.NaN)).toBe("$0.00");
    expect(roundUpCents(0.067835)).toBe(0.07);
    expect(roundUpCents(0.01)).toBe(0.01);
    expect(roundUpCents(0)).toBe(0);
  });

  it("formats bytes, counts and inline text", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatCount(14000)).toBe("14,000");
    expect(cleanInline("  a \n\t b  ")).toBe("a b");
  });

  it("allows only http(s) source URLs", () => {
    expect(safeHttpUrl("https://en.wikipedia.org/wiki/Eiffel_Tower")).toBe(
      "https://en.wikipedia.org/wiki/Eiffel_Tower",
    );
    expect(safeHttpUrl(" http://example.org/a ")).toBe("http://example.org/a");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("ftp://example.org/a")).toBeNull();
    expect(safeHttpUrl("data:text/html,hi")).toBeNull();
    expect(safeHttpUrl("not a url")).toBeNull();
    expect(domainOf("https://www.example.org/x")).toBe("example.org");
    expect(domainOf("nope")).toBe("");
  });
});

describe("configuration and demo data", () => {
  it("pins the verified standard models and endpoints", () => {
    expect(MODELS.stt).toBe("microsoft/mai-transcribe-2.5");
    expect(MODELS.text).toBe("openai/gpt-5.4-nano");
    expect(ENDPOINTS.gen).toBe("https://gen.pollinations.ai");
    expect(ENDPOINTS.exaMcp).toBe("https://gen.pollinations.ai/mcp/exa");
    expect(LIMITS.maxTranscriptChars).toBe(14000);
    expect(LIMITS.maxClaims).toBe(6);
    expect(PRICES.exaSearch).toBe(0.007);
  });

  it("ships a labelled demo that covers every verdict with real https reference URLs", () => {
    expect(DEMO_TRANSCRIPT.length).toBeGreaterThan(100);
    expect(DEMO_OUTCOME.sourceLabel.toLowerCase()).toContain("example demo");
    expect(DEMO_OUTCOME.claims).toHaveLength(5);
    expect(new Set(DEMO_OUTCOME.claims.map((claim) => claim.verdict))).toEqual(
      new Set(["supported", "contradicted", "unclear", "not_checkable"]),
    );
    const urls = new Set<string>();
    for (const claim of DEMO_OUTCOME.claims) {
      expect(claim.claim.length).toBeGreaterThan(10);
      expect(claim.explanation.length).toBeGreaterThan(10);
      expect(claim.timestamp).not.toBeNull();
      if (claim.verdict === "supported" || claim.verdict === "contradicted") {
        expect(claim.sources.length).toBeGreaterThan(0);
      }
      if (claim.verdict === "not_checkable") {
        expect(claim.sources).toHaveLength(0);
      }
      for (const source of claim.sources) {
        const safe = safeHttpUrl(source.url);
        expect(safe).toBe(source.url);
        expect(source.url.startsWith("https://en.wikipedia.org/wiki/")).toBe(true);
        expect(source.domain).toBe("en.wikipedia.org");
        expect(source.title.length).toBeGreaterThan(3);
        expect(urls.has(source.url)).toBe(false);
        urls.add(source.url);
      }
    }
    expect(DEMO_OUTCOME.usage.calls).toBe(0);
    expect(DEMO_OUTCOME.usage.totalCost).toBe(0);
  });
});
