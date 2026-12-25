import {
  chatJson,
  PollinationsError,
  searchWeb,
  transcribeAudio,
  type CallOptions,
} from "./api";
import { LIMITS, MODELS, PRICES } from "./config";
import { cleanInline, formatClock, formatCount, normalizeTimestamp } from "./format";
import {
  cutAtLine,
  findTimestampInTranscript,
  isQuoteInTranscript,
  formatTranscriptForModel,
  prepareAudioForUpload,
} from "./media";
import type {
  CheckOutcome,
  ClaimResult,
  ProgressEvent,
  SearchSource,
  UsageSummary,
  Verdict,
} from "./types";

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

export const EXTRACT_SYSTEM = `You are the claim desk for a fact-checking newsroom. From the transcript, extract the factual claims that a researcher can check against public web sources.
Include: statistics, dates, named events, quotes attributed to named people or organizations, scientific, historical and geographic statements, and clear comparisons.
Skip: opinions, jokes, predictions, greetings, questions, personal anecdotes without factual content, vague statements, and claims about what the speaker will do.
Prefer specific, standalone claims that matter to a viewer. Do not repeat the same claim.
Rewrite each claim as a clear standalone sentence, keeping names, numbers and dates. "quote" must be a short verbatim excerpt (at most 200 characters) from the transcript that contains the claim. "timestamp" is the [mm:ss] marker of the transcript line where the claim appears, or null when the transcript has no timestamps.
Keep claim and quote in the transcript's language. Return at most ${LIMITS.maxClaims} claims, best first.
Return ONLY JSON in this shape: {"claims":[{"claim":"...","quote":"...","timestamp":"mm:ss"}]}
If there are no checkable claims, return {"claims":[]}.`;

export const VERDICT_SYSTEM = `You are a careful fact-checker. Judge the claim ONLY from the numbered search results provided by the user. Do not use outside knowledge to confirm or deny the claim, and never invent sources or URLs.
Choose exactly one verdict:
- "supported": at least one source directly states that the core claim is true.
- "contradicted": at least one source directly states that the core claim is false.
- "unclear": sources exist but do not conclusively confirm or refute the claim, or they conflict, or they only partly address it.
- "not_checkable": the statement is not a verifiable factual claim (for example an opinion, a prediction, a joke, or private information).
"source_ids" must list the numbers of the sources that establish the verdict. Use an empty list for "not_checkable" or when no source helps. Quote or closely follow the sources; do not add facts that are not in them.
Write "explanation" as one or two plain English sentences for a general reader.
Return ONLY JSON: {"verdict":"supported|contradicted|unclear|not_checkable","explanation":"...","source_ids":[1]}`;

// ---------------------------------------------------------------------------
// Usage and estimates
// ---------------------------------------------------------------------------

export function emptyUsage(): UsageSummary {
  return {
    sttSeconds: 0,
    sttCost: 0,
    extractPromptTokens: 0,
    extractCompletionTokens: 0,
    extractCost: 0,
    searchCount: 0,
    searchCost: 0,
    verdictPromptTokens: 0,
    verdictCompletionTokens: 0,
    verdictCost: 0,
    calls: 0,
    totalCost: 0,
  };
}

export interface RunEstimate {
  total: number;
  stt: number;
  extraction: number;
  searches: number;
  verdicts: number;
  claimCount: number;
}

/** Worst-case cost for one run, assuming the maximum number of claims. */
export function estimateRun(opts: {
  transcriptChars?: number;
  audioSeconds?: number;
}): RunEstimate {
  const claimCount = LIMITS.maxClaims;
  const seconds = Math.max(0, opts.audioSeconds ?? 0);
  const chars = Math.max(
    0,
    opts.transcriptChars ?? Math.round(seconds * 15),
  );
  const stt = seconds * PRICES.sttPerSecond;
  const extractPrompt = Math.ceil(chars / 4) + 500;
  const extraction =
    extractPrompt * PRICES.textPromptPerToken +
    900 * PRICES.textCompletionPerToken;
  const searches = claimCount * PRICES.exaSearch;
  const verdictPrompt = 2200;
  const verdictCompletion = 450;
  const verdicts =
    claimCount *
    (verdictPrompt * PRICES.textPromptPerToken +
      verdictCompletion * PRICES.textCompletionPerToken);
  return {
    total: stt + extraction + searches + verdicts,
    stt,
    extraction,
    searches,
    verdicts,
    claimCount,
  };
}

export interface UsageLine {
  label: string;
  detail: string;
  cost: number;
}

export function usageLines(usage: UsageSummary): UsageLine[] {
  const lines: UsageLine[] = [];
  if (usage.sttSeconds > 0 || usage.sttCost > 0) {
    lines.push({
      label: "Transcription",
      detail: `${formatClock(usage.sttSeconds)} of audio · ${MODELS.stt}`,
      cost: usage.sttCost,
    });
  }
  const extractTokens = usage.extractPromptTokens + usage.extractCompletionTokens;
  if (extractTokens > 0 || usage.extractCost > 0) {
    lines.push({
      label: "Claim finding",
      detail: `${formatCount(extractTokens)} tokens · ${MODELS.text}`,
      cost: usage.extractCost,
    });
  }
  if (usage.searchCount > 0) {
    lines.push({
      label: "Web search",
      detail: `${usage.searchCount} Exa ${usage.searchCount === 1 ? "search" : "searches"} · Pollinations MCP`,
      cost: usage.searchCost,
    });
  }
  const verdictTokens = usage.verdictPromptTokens + usage.verdictCompletionTokens;
  if (verdictTokens > 0 || usage.verdictCost > 0) {
    lines.push({
      label: "Verdicts",
      detail: `${formatCount(verdictTokens)} tokens · ${MODELS.text}`,
      cost: usage.verdictCost,
    });
  }
  return lines;
}

// ---------------------------------------------------------------------------
// JSON parsing helpers
// ---------------------------------------------------------------------------

/** Parse a JSON object from model output, tolerating code fences and chatter. */
export function parseJsonObject(content: string): Record<string, unknown> | null {
  let text = content.trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) text = fenced[1].trim();
  const attempts = [text];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) attempts.push(text.slice(start, end + 1));
  for (const attempt of attempts) {
    try {
      const parsed: unknown = JSON.parse(attempt);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try the next shape.
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Claim extraction
// ---------------------------------------------------------------------------

export interface ExtractedClaim {
  claim: string;
  quote: string;
  timestamp: string | null;
}

function claimKey(claim: string): string {
  return claim
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalize the extractor's JSON. Throws on a missing claims array. */
export function parseClaimList(content: string): ExtractedClaim[] {
  const data = parseJsonObject(content);
  if (!data || !Array.isArray(data.claims)) {
    throw new PollinationsError(
      "The claim finder returned an unreadable answer. Try again.",
      { status: 502, code: "BAD_CLAIMS" },
    );
  }
  const claims: ExtractedClaim[] = [];
  const seen = new Set<string>();
  for (const raw of data.claims) {
    if (claims.length >= LIMITS.maxClaims) break;
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const claim = cleanInline(typeof item.claim === "string" ? item.claim : "").slice(0, 400);
    if (claim.length < 8) continue;
    const key = claimKey(claim);
    if (!key || seen.has(key)) continue;
    let quote = cleanInline(typeof item.quote === "string" ? item.quote : "");
    if (!quote) quote = claim;
    quote = quote.slice(0, 320);
    const timestamp = normalizeTimestamp(item.timestamp);
    seen.add(key);
    claims.push({ claim, quote, timestamp });
  }
  return claims;
}

export interface ExtractOutcome {
  claims: ExtractedClaim[];
  promptTokens: number;
  completionTokens: number;
  cost: number;
}

export async function extractClaims(
  opts: { apiKey: string; transcriptForModel: string } & CallOptions,
): Promise<ExtractOutcome> {
  const user = `Transcript (square brackets hold timestamps when available):\n${opts.transcriptForModel}`;
  const answer = await chatJson({
    apiKey: opts.apiKey,
    system: EXTRACT_SYSTEM,
    user,
    maxCompletionTokens: 1600,
    fetchImpl: opts.fetchImpl,
    sleep: opts.sleep,
    retries: opts.retries,
  });
  return {
    claims: parseClaimList(answer.content),
    promptTokens: answer.promptTokens,
    completionTokens: answer.completionTokens,
    cost: answer.cost,
  };
}

// ---------------------------------------------------------------------------
// Verdict validation
// ---------------------------------------------------------------------------

export function verdictLabel(verdict: Verdict): string {
  switch (verdict) {
    case "supported":
      return "Supported";
    case "contradicted":
      return "Contradicted";
    case "unclear":
      return "Unclear";
    case "not_checkable":
      return "Not checkable";
  }
}

export function normalizeVerdict(value: unknown): Verdict | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (["supported", "support", "true", "correct", "accurate"].includes(key)) return "supported";
  if (["contradicted", "contradict", "false", "incorrect", "refuted", "debunked"].includes(key))
    return "contradicted";
  if (["unclear", "unknown", "mixed", "uncertain", "insufficient", "unverified"].includes(key))
    return "unclear";
  if (["not_checkable", "uncheckable", "not_verifiable"].includes(key)) return "not_checkable";
  return null;
}

export interface FinalVerdict {
  verdict: Verdict;
  explanation: string;
  sources: SearchSource[];
  sourcesNote: string;
}

/**
 * Enforce the source rule: a conclusive verdict needs at least one real
 * search result cited by index. Sources always come from the search results,
 * never from model text.
 */
export function finalizeVerdict(
  raw: { verdict?: unknown; explanation?: unknown; source_ids?: unknown },
  results: SearchSource[],
): FinalVerdict {
  const parsedVerdict = normalizeVerdict(raw.verdict);
  const rawExplanation = cleanInline(
    typeof raw.explanation === "string" ? raw.explanation : "",
  ).slice(0, 600);

  const cited: SearchSource[] = [];
  const seen = new Set<number>();
  const ids = Array.isArray(raw.source_ids) ? raw.source_ids : [];
  for (const value of ids) {
    const id = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    if (!Number.isInteger(id) || id < 1 || id > results.length || seen.has(id)) continue;
    seen.add(id);
    cited.push(results[id - 1]);
  }

  if (parsedVerdict === "not_checkable") {
    return {
      verdict: "not_checkable",
      explanation: rawExplanation || "This statement is not a checkable factual claim.",
      sources: [],
      sourcesNote: "Not a verifiable factual claim, so no sources apply.",
    };
  }

  if (results.length === 0) {
    return {
      verdict: "unclear",
      explanation: "No usable web sources were found for this claim.",
      sources: [],
      sourcesNote: "No usable sources found.",
    };
  }

  if (parsedVerdict === "supported" || parsedVerdict === "contradicted") {
    if (cited.length === 0) {
      return {
        verdict: "unclear",
        explanation:
          "No usable source directly backs this verdict, so it is marked unclear.",
        sources: results.slice(0, 3),
        sourcesNote: "Reviewed; none were cited for a conclusive verdict.",
      };
    }
    return {
      verdict: parsedVerdict,
      explanation:
        rawExplanation ||
        (parsedVerdict === "supported"
          ? "The cited sources support this claim."
          : "The cited sources contradict this claim."),
      sources: cited,
      sourcesNote: "Cited as the basis for this verdict.",
    };
  }

  // unclear (explicit or unrecognized verdict)
  const sources = cited.length > 0 ? cited : results.slice(0, 3);
  return {
    verdict: "unclear",
    explanation:
      rawExplanation || "The sources found do not clearly confirm or contradict this claim.",
    sources,
    sourcesNote:
      cited.length > 0
        ? "Reviewed; none were conclusive."
        : "Reviewed; none directly confirm or contradict the claim.",
  };
}

export interface VerifyUsage {
  searchCalls: number;
  searchCost: number;
  verdictCalls: number;
  verdictPromptTokens: number;
  verdictCompletionTokens: number;
  verdictCost: number;
}

export interface VerifyOutcome {
  result: ClaimResult;
  usage: VerifyUsage;
}

function isFatal(error: unknown, includeBadRequest = false): boolean {
  return (
    error instanceof PollinationsError &&
    (error.status === 401 ||
      error.status === 402 ||
      error.status === 403 ||
      (includeBadRequest && error.status === 400))
  );
}

function zeroVerifyUsage(): VerifyUsage {
  return {
    searchCalls: 0,
    searchCost: 0,
    verdictCalls: 0,
    verdictPromptTokens: 0,
    verdictCompletionTokens: 0,
    verdictCost: 0,
  };
}

function buildSourcesBlock(results: SearchSource[]): string {
  return results
    .map((source) => {
      const lines = [`[${source.id}] ${source.title}`, `URL: ${source.url}`];
      if (source.published) lines.push(`Published: ${source.published}`);
      if (source.snippet) lines.push(`Excerpt: ${source.snippet}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

export async function verifyClaim(
  opts: { apiKey: string; claim: ExtractedClaim } & CallOptions,
): Promise<VerifyOutcome> {
  const usage = zeroVerifyUsage();
  const base = {
    claim: opts.claim.claim,
    quote: opts.claim.quote,
    timestamp: opts.claim.timestamp,
  };

  let search: { results: SearchSource[]; cost: number };
  usage.searchCalls = 1;
  try {
    search = await searchWeb({
      apiKey: opts.apiKey,
      query: opts.claim.claim,
      numResults: 5,
      fetchImpl: opts.fetchImpl,
      sleep: opts.sleep,
      retries: opts.retries,
    });
  } catch (error) {
    if (isFatal(error)) throw error;
    return {
      usage,
      result: {
        ...base,
        verdict: "unclear",
        explanation: "Web search was unavailable for this claim, so it could not be checked.",
        sources: [],
        sourcesNote: "No usable sources found: the search did not complete.",
      },
    };
  }
  usage.searchCost = search.cost;
  const results = search.results;

  if (results.length === 0) {
    return {
      usage,
      result: {
        ...base,
        verdict: "unclear",
        explanation: "No usable web sources were found for this claim.",
        sources: [],
        sourcesNote: "No usable sources found.",
      },
    };
  }

  const user = [
    `Claim: ${opts.claim.claim}`,
    opts.claim.quote && opts.claim.quote !== opts.claim.claim
      ? `Said in the clip: "${opts.claim.quote}"`
      : "",
    opts.claim.timestamp ? `Timestamp: ${opts.claim.timestamp}` : "",
    "",
    "Search results (use only these; cite them by number):",
    buildSourcesBlock(results),
  ]
    .filter((line, index, list) => !(line === "" && list[index - 1] === ""))
    .join("\n");

  usage.verdictCalls = 1;
  let answer;
  try {
    answer = await chatJson({
      apiKey: opts.apiKey,
      system: VERDICT_SYSTEM,
      user,
      maxCompletionTokens: 900,
      fetchImpl: opts.fetchImpl,
      sleep: opts.sleep,
      retries: opts.retries,
    });
  } catch (error) {
    if (isFatal(error, true)) throw error;
    usage.verdictCalls = 0;
    return {
      usage,
      result: {
        ...base,
        verdict: "unclear",
        explanation: "The check model did not return an answer, so this claim stays unclear.",
        sources: results.slice(0, 3),
        sourcesNote: "Reviewed; no verdict was reached.",
      },
    };
  }

  usage.verdictPromptTokens = answer.promptTokens;
  usage.verdictCompletionTokens = answer.completionTokens;
  usage.verdictCost = answer.cost;

  const parsed = parseJsonObject(answer.content);
  if (!parsed) {
    return {
      usage,
      result: {
        ...base,
        verdict: "unclear",
        explanation: "The check model returned an unreadable answer, so this claim stays unclear.",
        sources: results.slice(0, 3),
        sourcesNote: "Reviewed; no verdict was reached.",
      },
    };
  }

  const final = finalizeVerdict(parsed, results);
  return {
    usage,
    result: {
      ...base,
      verdict: final.verdict,
      explanation: final.explanation,
      sources: final.sources,
      sourcesNote: final.sourcesNote,
    },
  };
}

// ---------------------------------------------------------------------------
// Full run
// ---------------------------------------------------------------------------

export type RunInput =
  | { kind: "text"; text: string }
  | {
      kind: "media";
      mediaKind: "audio" | "video";
      file: Blob;
      filename: string;
      durationSec: number | null;
    };

export interface RunOptions extends CallOptions {
  apiKey: string;
  input: RunInput;
  onProgress?: (event: ProgressEvent) => void;
}

export async function runCheck(opts: RunOptions): Promise<CheckOutcome> {
  const { apiKey, input } = opts;
  const usage = emptyUsage();
  const emit = (
    event: Omit<ProgressEvent, "spend" | "calls">,
  ): void => {
    opts.onProgress?.({
      ...event,
      spend: usage.totalCost,
      calls: usage.calls,
    });
  };

  const isMedia = input.kind === "media";
  let sourceLabel = "Pasted transcript";
  let durationSec: number | undefined;
  let transcriptText = "";
  let transcriptForModel = "";
  let truncated = false;

  if (input.kind === "text") {
    const text = input.text.trim();
    if (text.length < 40) {
      throw new PollinationsError(
        "Paste at least a sentence or two (40 characters or more).",
        { status: 400, code: "INPUT_TOO_SHORT" },
      );
    }
    if (text.length > LIMITS.maxTranscriptChars) {
      throw new PollinationsError(
        `This transcript is ${formatCount(text.length)} characters. The limit is ${formatCount(LIMITS.maxTranscriptChars)}. Trim it or upload a shorter clip.`,
        { status: 400, code: "INPUT_TOO_LONG" },
      );
    }
    transcriptText = text;
    transcriptForModel = text;
  } else {
    emit({
      stage: "prepare",
      status: "active",
      message:
        input.mediaKind === "video"
          ? "Taking the audio out of your video in this browser…"
          : "Preparing your audio…",
      progress: 0.02,
    });
    const prepared = await prepareAudioForUpload(
      input.file,
      input.filename,
      input.mediaKind,
      input.durationSec,
    );
    durationSec = prepared.seconds;
    emit({
      stage: "prepare",
      status: "done",
      message: prepared.converted ? "Audio prepared locally." : "Audio is ready.",
      progress: 0.07,
    });
    emit({
      stage: "transcribe",
      status: "active",
      message: "Transcribing audio with Pollinations…",
      progress: 0.1,
    });
    usage.calls += 1;
    const transcription = await transcribeAudio({
      apiKey,
      audio: prepared.blob,
      filename: prepared.filename,
      durationHintSec: prepared.seconds,
      fetchImpl: opts.fetchImpl,
      sleep: opts.sleep,
      retries: opts.retries,
    });
    usage.sttSeconds = transcription.seconds;
    usage.sttCost = transcription.cost;
    usage.totalCost += transcription.cost;
    durationSec = transcription.durationSec || durationSec;
    sourceLabel = `${input.mediaKind === "video" ? "Video" : "Audio"}: ${input.filename}`;
    transcriptText = transcription.text;
    transcriptForModel = formatTranscriptForModel(transcription.text, transcription.segments);
    if (transcriptForModel.length > LIMITS.maxModelTranscriptChars) {
      transcriptForModel = cutAtLine(transcriptForModel, LIMITS.maxModelTranscriptChars);
      truncated = true;
    }
    emit({
      stage: "transcribe",
      status: "done",
      message: "Audio transcribed.",
      progress: 0.22,
      claimCount: undefined,
    });
  }

  const extractStart = isMedia ? 0.26 : 0.05;
  const checkStart = isMedia ? 0.36 : 0.22;
  emit({
    stage: "extract",
    status: "active",
    message: "Finding checkable claims…",
    progress: extractStart,
  });
  usage.calls += 1;
  const extracted = await extractClaims({
    apiKey,
    transcriptForModel,
    fetchImpl: opts.fetchImpl,
    sleep: opts.sleep,
    retries: opts.retries,
  });
  usage.extractPromptTokens += extracted.promptTokens;
  usage.extractCompletionTokens += extracted.completionTokens;
  usage.extractCost += extracted.cost;
  usage.totalCost += extracted.cost;

  const claims = extracted.claims.map((claim) => ({
    ...claim,
    // Only show words as "said in the clip" when they are in the transcript.
    quote: isQuoteInTranscript(transcriptForModel, claim.quote) ? claim.quote : "",
    timestamp:
      claim.timestamp ?? findTimestampInTranscript(transcriptForModel, claim.quote),
  }));
  const claimCount = claims.length;

  emit({
    stage: "extract",
    status: "done",
    message:
      claimCount > 0
        ? `Found ${claimCount} checkable ${claimCount === 1 ? "claim" : "claims"}.`
        : "No checkable claims found.",
    progress: checkStart,
    claimCount,
  });

  const results: ClaimResult[] = [];
  const checkEnd = 0.97;
  for (let i = 0; i < claims.length; i++) {
    emit({
      stage: "check",
      status: "active",
      message: `Claim ${i + 1} of ${claimCount}: searching the web and reading sources…`,
      claimIndex: i + 1,
      claimCount,
      progress: checkStart + (checkEnd - checkStart) * (i / claimCount),
    });
    const verified = await verifyClaim({
      apiKey,
      claim: claims[i],
      fetchImpl: opts.fetchImpl,
      sleep: opts.sleep,
      retries: opts.retries,
    });
    usage.searchCount += verified.usage.searchCalls;
    usage.searchCost += verified.usage.searchCost;
    usage.verdictPromptTokens += verified.usage.verdictPromptTokens;
    usage.verdictCompletionTokens += verified.usage.verdictCompletionTokens;
    usage.verdictCost += verified.usage.verdictCost;
    usage.calls += verified.usage.searchCalls + verified.usage.verdictCalls;
    usage.totalCost += verified.usage.searchCost + verified.usage.verdictCost;
    results.push(verified.result);
    emit({
      stage: "check",
      status: "active",
      message: `Checked claim ${i + 1} of ${claimCount}.`,
      claimIndex: i + 1,
      claimCount,
      progress: checkStart + (checkEnd - checkStart) * ((i + 1) / claimCount),
    });
  }

  emit({
    stage: "done",
    status: "done",
    message:
      results.length > 0
        ? "Check complete."
        : "Check complete. No checkable claims were found.",
    progress: 1,
    claimCount,
  });

  return {
    sourceLabel,
    transcriptText,
    durationSec,
    claims: results,
    usage,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// Copy text
// ---------------------------------------------------------------------------

export function buildCopyText(claim: ClaimResult, opts: { demo?: boolean } = {}): string {
  const lines: string[] = [];
  if (opts.demo) lines.push("EXAMPLE DEMO — canned sample result (not a live check)", "");
  lines.push(`Claim: ${claim.claim}`);
  lines.push(`Verdict: ${verdictLabel(claim.verdict)}`);
  if (claim.timestamp) lines.push(`Timestamp: ${claim.timestamp}`);
  lines.push(`Why: ${claim.explanation}`);
  if (claim.sources.length > 0) {
    lines.push("Sources:");
    for (const source of claim.sources) lines.push(`- ${source.title} — ${source.url}`);
  } else {
    lines.push(`Sources: none usable (${claim.sourcesNote})`);
  }
  return lines.join("\n");
}
