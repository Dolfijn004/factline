import { ENDPOINTS, MODELS, PRICES } from "./config";
import { cleanInline, domainOf, safeHttpUrl } from "./format";
import type { Balance, SearchSource, TranscriptSegment } from "./types";

/** Options every Pollinations call accepts. Tests inject fetch and sleep. */
export interface CallOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  retries?: number;
}

export class PollinationsError extends Error {
  status: number;
  code: string;
  retryAfterSec: number | null;

  constructor(
    message: string,
    opts: { status?: number; code?: string; retryAfterSec?: number | null } = {},
  ) {
    super(message);
    this.name = "PollinationsError";
    this.status = opts.status ?? 0;
    this.code = opts.code ?? "";
    this.retryAfterSec = opts.retryAfterSec ?? null;
  }
}

const NETWORK_MESSAGE =
  "Could not reach Pollinations. Check your internet connection and try again.";

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Map any failure to a short, plain-English message for the UI. */
export function friendlyError(error: unknown): string {
  if (error instanceof PollinationsError) {
    if (error.status === 401)
      return "Your Pollinations sign-in is missing or expired. Sign in again and retry.";
    if (error.status === 402) {
      if (error.code === "INSUFFICIENT_BALANCE")
        return "Your Pollinations balance cannot cover this request. Add credit or use a shorter clip, then try again.";
      if (error.code === "KEY_BUDGET_EXHAUSTED")
        return "The budget on this Pollinations sign-in is used up. Sign in again to approve a new budget.";
      if (error.code === "QUEST_POLLEN_ONLY" || error.code === "QUEST_POLLEN_RESTRICTED")
        return "This Pollinations sign-in cannot use the needed balance. Sign in again and approve the requested access.";
      return "Pollinations could not charge your balance for this request (HTTP 402). Check your balance and try again.";
    }
    if (error.status === 403)
      return "This Pollinations sign-in is not allowed to use this feature. Sign in again and approve the requested access.";
    if (error.status === 413)
      return "The audio file is too large for Pollinations transcription (max 50 MB). Use a shorter clip.";
    if (error.status === 422)
      return "Pollinations refused this input (HTTP 422). Try another clip or trim the transcript.";
    if (error.status === 429)
      return "Pollinations rate limit reached. Wait a moment and try again.";
    if (error.status >= 500)
      return `Pollinations is temporarily unavailable (HTTP ${error.status}). Try again in a moment.`;
    if (error.status === 0) return error.message || NETWORK_MESSAGE;
    return error.message || `Pollinations request failed (HTTP ${error.status}).`;
  }
  if (error instanceof Error && error.message) return error.message;
  return "Something went wrong. Try again.";
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(value);
  if (Number.isFinite(date)) {
    const diff = (date - Date.now()) / 1000;
    return diff > 0 ? diff : 0;
  }
  return null;
}

/** Turn a non-2xx Pollinations response into a typed error. */
export function errorFromResponse(response: Response, text: string): PollinationsError {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: keep the raw text as a fallback message.
  }
  const record = (body ?? {}) as Record<string, unknown>;
  const nested = record.error;
  const errObj = (nested && typeof nested === "object" ? nested : {}) as Record<string, unknown>;
  const code =
    typeof errObj.code === "string"
      ? errObj.code
      : typeof record.code === "string"
        ? record.code
        : "";
  const message =
    typeof nested === "string"
      ? nested
      : typeof errObj.message === "string"
        ? errObj.message
        : typeof record.message === "string"
          ? record.message
          : text.slice(0, 200).trim() || `HTTP ${response.status}`;
  return new PollinationsError(message, {
    status: response.status,
    code,
    retryAfterSec: parseRetryAfter(response.headers.get("retry-after")),
  });
}

/** One HTTP attempt: network problems and non-2xx answers become PollinationsError. */
async function request(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch {
    throw new PollinationsError(NETWORK_MESSAGE, { status: 0, code: "NETWORK" });
  }
  if (response.ok) return response;
  const text = await response.text().catch(() => "");
  throw errorFromResponse(response, text);
}

function isTransient(error: unknown): error is PollinationsError {
  return (
    error instanceof PollinationsError &&
    (error.status === 429 ||
      error.status === 0 ||
      error.status === 500 ||
      error.status === 502 ||
      error.status === 503)
  );
}

/** Retry rate limits and transient failures once, respecting Retry-After. */
async function withRetry<T>(
  run: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  retries: number,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (!isTransient(error) || attempt >= retries) throw error;
      const waitMs =
        error.status === 429
          ? Math.min(Math.max((error.retryAfterSec ?? 1) * 1000, 250), 10_000)
          : 400 * (attempt + 1);
      attempt++;
      await sleep(waitMs);
    }
  }
}

function resolveCall(options: CallOptions) {
  return {
    fetchImpl: options.fetchImpl ?? fetch,
    sleep: options.sleep ?? defaultSleep,
    retries: options.retries ?? 1,
  };
}

// ---------------------------------------------------------------------------
// Speech to text
// ---------------------------------------------------------------------------

export interface TranscriptionResult {
  text: string;
  segments: TranscriptSegment[];
  durationSec: number;
  language?: string;
  seconds: number;
  cost: number;
}

export async function transcribeAudio(
  opts: {
    apiKey: string;
    audio: Blob;
    filename: string;
    durationHintSec?: number | null;
  } & CallOptions,
): Promise<TranscriptionResult> {
  const { fetchImpl, sleep, retries } = resolveCall(opts);

  const body = await withRetry(async () => {
    const form = new FormData();
    form.append("file", opts.audio, opts.filename);
    form.append("model", MODELS.stt);
    form.append("response_format", "verbose_json");
    const response = await request(
      `${ENDPOINTS.gen}/v1/audio/transcriptions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${opts.apiKey}`, Accept: "application/json" },
        body: form,
      },
      fetchImpl,
    );
    const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!json || typeof json !== "object")
      throw new PollinationsError("Transcription returned an unreadable answer.", {
        status: 502,
        code: "BAD_RESPONSE",
      });
    return json;
  }, sleep, retries);

  return parseTranscriptionBody(body, opts.durationHintSec ?? null);
}

/** Normalize Pollinations' verbose_json transcription (also handles plain json). */
export function parseTranscriptionBody(
  body: Record<string, unknown>,
  durationHintSec: number | null = null,
): TranscriptionResult {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) {
    throw new PollinationsError("No speech was found in this audio.", {
      status: 422,
      code: "EMPTY_TRANSCRIPT",
    });
  }
  const usage = (body.usage ?? {}) as Record<string, unknown>;
  const rawSegments = Array.isArray(body.segments) ? body.segments : [];
  const segments: TranscriptSegment[] = [];
  for (const raw of rawSegments) {
    if (!raw || typeof raw !== "object") continue;
    const seg = raw as Record<string, unknown>;
    const start = Number(seg.start);
    const end = Number(seg.end);
    const segText = typeof seg.text === "string" ? seg.text.trim() : "";
    if (!segText || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    segments.push({ start: Math.max(0, start), end: Math.max(start, end), text: segText });
  }
  const duration = Number(body.duration);
  const usedSeconds = Number(usage.seconds);
  const seconds = Number.isFinite(usedSeconds) && usedSeconds > 0
    ? usedSeconds
    : Number.isFinite(duration) && duration > 0
      ? duration
      : (durationHintSec ?? 0);
  const durationSec = Number.isFinite(duration) && duration > 0 ? duration : seconds;
  return {
    text,
    segments,
    durationSec,
    language: typeof body.language === "string" ? body.language : undefined,
    seconds,
    cost: seconds * PRICES.sttPerSecond,
  };
}

// ---------------------------------------------------------------------------
// Chat completions (JSON)
// ---------------------------------------------------------------------------

export interface ChatJsonResult {
  content: string;
  promptTokens: number;
  completionTokens: number;
  cost: number;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string")
          return (part as { text: string }).text;
        return "";
      })
      .join("");
  }
  return "";
}

function toInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export async function chatJson(
  opts: {
    apiKey: string;
    system: string;
    user: string;
    maxCompletionTokens?: number;
  } & CallOptions,
): Promise<ChatJsonResult> {
  const { fetchImpl, sleep, retries } = resolveCall(opts);

  return withRetry(async () => {
    const response = await request(
      `${ENDPOINTS.gen}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          model: MODELS.text,
          messages: [
            { role: "system", content: opts.system },
            { role: "user", content: opts.user },
          ],
          response_format: { type: "json_object" },
          reasoning_effort: "low",
          max_completion_tokens: opts.maxCompletionTokens ?? 1200,
        }),
      },
      fetchImpl,
    );
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      throw new PollinationsError("The text model returned an unreadable answer.", {
        status: 502,
        code: "BAD_RESPONSE",
      });
    }
    const choices = Array.isArray(body.choices) ? (body.choices as Record<string, unknown>[]) : [];
    const message = (choices[0]?.message ?? {}) as Record<string, unknown>;
    const content = extractMessageText(message.content).trim();
    const usage = (body.usage ?? {}) as Record<string, unknown>;
    const promptTokens = toInt(usage.prompt_tokens);
    const completionTokens = toInt(usage.completion_tokens);
    if (!content) {
      if (choices[0]?.finish_reason === "length") {
        throw new PollinationsError(
          "The text model ran out of output space. Try a shorter input.",
          { status: 502, code: "TRUNCATED" },
        );
      }
      throw new PollinationsError("The text model returned an empty answer.", {
        status: 502,
        code: "EMPTY_ANSWER",
      });
    }
    return {
      content,
      promptTokens,
      completionTokens,
      cost:
        promptTokens * PRICES.textPromptPerToken +
        completionTokens * PRICES.textCompletionPerToken,
    };
  }, sleep, retries);
}

// ---------------------------------------------------------------------------
// Web search through the Pollinations-hosted Exa Search MCP
// ---------------------------------------------------------------------------

/** Parse a JSON-RPC answer that may arrive as JSON or as an SSE stream. */
export function readJsonRpc(
  contentType: string,
  raw: string,
  id: number,
): { result?: Record<string, unknown>; error?: { message?: string } } {
  const candidates: Record<string, unknown>[] = [];
  if (contentType.toLowerCase().includes("text/event-stream")) {
    for (const event of raw.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!data) continue;
      try {
        candidates.push(JSON.parse(data) as Record<string, unknown>);
      } catch {
        // Ignore keep-alive and partial events.
      }
    }
  } else {
    try {
      candidates.push(JSON.parse(raw) as Record<string, unknown>);
    } catch {
      // Handled below as an unreadable answer.
    }
  }
  const match =
    candidates.find((message) => message.id === id) ??
    candidates.find((message) => "result" in message || "error" in message);
  if (!match) {
    throw new PollinationsError("Web search returned an unreadable response.", {
      status: 502,
      code: "BAD_RESPONSE",
    });
  }
  return match as { result?: Record<string, unknown>; error?: { message?: string } };
}

/** Parse the text tool result from Pollinations' Exa MCP into real sources. */
export function parseExaResults(text: string): SearchSource[] {
  if (!text || /^\s*No search results found\.?\s*$/i.test(text)) return [];
  const results: SearchSource[] = [];
  const seen = new Set<string>();
  for (const block of text.split(/\n\s*---\s*\n/)) {
    let title = "";
    let rawUrl = "";
    let published = "";
    const highlights: string[] = [];
    let inHighlights = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("Title:")) {
        title = line.slice(6).trim();
        inHighlights = false;
      } else if (line.startsWith("URL:")) {
        rawUrl = line.slice(4).trim();
        inHighlights = false;
      } else if (line.startsWith("Published:")) {
        published = line.slice(10).trim();
        inHighlights = false;
      } else if (line.startsWith("Author:")) {
        inHighlights = false;
      } else if (line.startsWith("Highlights:")) {
        inHighlights = true;
      } else if (inHighlights) {
        highlights.push(line.trim());
      }
    }
    const url = safeHttpUrl(rawUrl);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const cleanTitle = cleanInline(title).slice(0, 160);
    results.push({
      id: results.length + 1,
      title: cleanTitle || domainOf(url),
      url,
      domain: domainOf(url),
      snippet: cleanInline(highlights.join(" ")).slice(0, 600),
      ...(published ? { published: cleanInline(published).slice(0, 40) } : {}),
    });
  }
  return results;
}

export interface WebSearchResult {
  results: SearchSource[];
  cost: number;
}

export async function searchWeb(
  opts: { apiKey: string; query: string; numResults?: number } & CallOptions,
): Promise<WebSearchResult> {
  const { fetchImpl, sleep, retries } = resolveCall(opts);
  const numResults = Math.min(Math.max(opts.numResults ?? 5, 1), 10);
  const query = cleanInline(opts.query).slice(0, 400);

  return withRetry(async () => {
    let sessionId: string | null = null;
    const headers = (): Record<string, string> => ({
      Authorization: `Bearer ${opts.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    });

    // 1. initialize (Streamable HTTP MCP handshake)
    const initResponse = await request(
      ENDPOINTS.exaMcp,
      {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "factline", version: "1.0.0" },
          },
        }),
      },
      fetchImpl,
    );
    sessionId = initResponse.headers.get("mcp-session-id");
    const initMessage = readJsonRpc(
      initResponse.headers.get("content-type") ?? "",
      await initResponse.text(),
      1,
    );
    if (initMessage.error) {
      throw new PollinationsError(
        `Web search could not start: ${initMessage.error.message ?? "initialize failed"}`,
        { status: 502, code: "MCP_ERROR" },
      );
    }

    // 2. notifications/initialized (best effort; only auth/billing errors are fatal)
    try {
      const noteResponse = await fetchImpl(ENDPOINTS.exaMcp, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      if (noteResponse.status === 401 || noteResponse.status === 402 || noteResponse.status === 403) {
        const text = await noteResponse.text().catch(() => "");
        throw errorFromResponse(noteResponse, text);
      }
      await noteResponse.arrayBuffer().catch(() => undefined);
    } catch (error) {
      if (error instanceof PollinationsError) throw error;
      // A dropped notification is not fatal; the tool call below reports real problems.
    }

    // 3. tools/call web_search_exa
    const callResponse = await request(
      ENDPOINTS.exaMcp,
      {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "web_search_exa",
            arguments: { query, numResults },
          },
        }),
      },
      fetchImpl,
    );
    const costHeader = callResponse.headers.get("x-pollinations-mcp-cost");
    const headerCost = costHeader === null ? NaN : Number(costHeader);
    const cost =
      Number.isFinite(headerCost) && headerCost >= 0 ? headerCost : PRICES.exaSearch;
    const message = readJsonRpc(
      callResponse.headers.get("content-type") ?? "",
      await callResponse.text(),
      2,
    );
    if (message.error) {
      throw new PollinationsError(
        `Web search failed: ${message.error.message ?? "unknown error"}`,
        { status: 502, code: "MCP_TOOL_ERROR" },
      );
    }
    const content = Array.isArray(message.result?.content)
      ? (message.result?.content as Record<string, unknown>[])
      : [];
    const text = content
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("\n");
    return { results: parseExaResults(text).slice(0, numResults), cost };
  }, sleep, retries);
}

// ---------------------------------------------------------------------------
// Account balance
// ---------------------------------------------------------------------------

export async function getBalance(
  apiKey: string,
  options: CallOptions = {},
): Promise<Balance> {
  try {
    const { fetchImpl } = resolveCall(options);
    const response = await request(
      `${ENDPOINTS.gen}/account/balance`,
      { headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" } },
      fetchImpl,
    );
    const body = (await response.json()) as Record<string, unknown>;
    const account = (body.accountBalance ?? null) as Record<string, unknown> | null;
    const total = Number(body.balance);
    const quest = account ? Number(account.tier) : NaN;
    const paid = account ? Number(account.paid) : NaN;
    return {
      known: true,
      total: Number.isFinite(total) ? total : 0,
      quest: Number.isFinite(quest) ? quest : null,
      paid: Number.isFinite(paid) ? paid : null,
    };
  } catch {
    return { known: false, total: 0, quest: null, paid: null };
  }
}
