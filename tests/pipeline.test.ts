import { describe, expect, it } from "vitest";
import { friendlyError, PollinationsError } from "../src/api";
import { MODELS, PRICES } from "../src/config";
import { formatUsd, roundUpCents } from "../src/format";
import {
  buildCopyText,
  emptyUsage,
  estimateRun,
  finalizeVerdict,
  normalizeVerdict,
  parseClaimList,
  parseJsonObject,
  runCheck,
  usageLines,
  verdictLabel,
  verifyClaim,
  type ExtractedClaim,
} from "../src/pipeline";
import type {
  ClaimResult,
  ProgressEvent,
  SearchSource,
  UsageSummary,
} from "../src/types";

// ---------------------------------------------------------------------------
// Test harness: mocked Pollinations backend (chat, Exa MCP, transcription)
// ---------------------------------------------------------------------------

type FetchInput = RequestInfo | URL;

function urlOf(input: FetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function errorEnvelope(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return jsonResponse({ status, success: false, error: { code, message } }, status, headers);
}

function chatAnswer(content: unknown, promptTokens: number, completionTokens: number): Response {
  return jsonResponse({
    choices: [
      {
        finish_reason: "stop",
        message: { role: "assistant", content: typeof content === "string" ? content : JSON.stringify(content) },
      },
    ],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
  });
}

function sseResponse(id: number, text: string): Response {
  const data = JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }] },
  });
  return new Response(`event: message\ndata: ${data}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream", "x-pollinations-mcp-cost": "0.007" },
  });
}

interface MockResult {
  title: string;
  url: string;
  snippet?: string;
}

function exaText(items: MockResult[]): string {
  if (items.length === 0) return "No search results found.";
  return items
    .map((item) =>
      [
        `Title: ${item.title}`,
        `URL: ${item.url}`,
        ...(item.snippet ? ["Highlights:", item.snippet] : []),
      ].join("\n"),
    )
    .join("\n\n---\n\n");
}

interface MockClaim {
  claim: string;
  quote?: string;
  timestamp?: string | number | null;
}

type SearchReturn = { results: MockResult[] } | Response;

interface HarnessOptions {
  claims?: MockClaim[];
  extractRaw?: string;
  search?: (query: string) => SearchReturn;
  verdict?: (user: string) => unknown;
  transcribe?: Record<string, unknown> | (() => Response);
  chatIntercept?: (system: string, user: string) => Response | null;
}

function createHarness(options: HarnessOptions = {}) {
  const calls = {
    auth: [] as string[],
    stt: [] as FormData[],
    chat: [] as { system: string; user: string; body: Record<string, unknown> }[],
    exaMethods: [] as string[],
    exaTool: [] as Record<string, unknown>[],
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = urlOf(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers.Authorization) calls.auth.push(headers.Authorization);

    if (url.endsWith("/v1/audio/transcriptions")) {
      calls.stt.push(init?.body as FormData);
      if (typeof options.transcribe === "function") return options.transcribe();
      return jsonResponse({
        text: "The Eiffel Tower is 330 metres tall. It was completed in 1889.",
        segments: [
          { id: 0, start: 0, end: 4, text: "The Eiffel Tower is 330 metres tall." },
          { id: 1, start: 6.2, end: 10, text: "It was completed in 1889." },
        ],
        duration: 11,
        language: "en",
        usage: { type: "duration", seconds: 11 },
        ...(options.transcribe ?? {}),
      });
    }

    if (url.endsWith("/mcp/exa")) {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const method = String(rpc.method ?? "");
      calls.exaMethods.push(method);
      if (method === "initialize") {
        return jsonResponse(
          { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18" } },
          200,
          { "mcp-session-id": "sess-test" },
        );
      }
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/call") {
        calls.exaTool.push(rpc);
        const params = rpc.params as { arguments?: { query?: string } } | undefined;
        const query = params?.arguments?.query ?? "";
        const res: SearchReturn = options.search ? options.search(query) : { results: [] };
        if (res instanceof Response) return res;
        return sseResponse(Number(rpc.id), exaText(res.results));
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: { message: `Unexpected method ${method}` },
      });
    }

    if (url.endsWith("/v1/chat/completions")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> & {
        messages?: { role: string; content: string }[];
      };
      const messages = body.messages ?? [];
      const system = messages.find((m) => m.role === "system")?.content ?? "";
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      calls.chat.push({ system, user, body });
      const intercepted = options.chatIntercept?.(system, user) ?? null;
      if (intercepted) return intercepted;
      if (system.includes("claim desk")) {
        const raw = options.extractRaw ?? JSON.stringify({ claims: options.claims ?? [] });
        return chatAnswer(raw, 1200, 150);
      }
      const verdict = options.verdict
        ? options.verdict(user)
        : { verdict: "unclear", explanation: "No clear answer.", source_ids: [] };
      if (verdict instanceof Response) return verdict;
      return chatAnswer(verdict, 300, 60);
    }

    throw new Error(`Unexpected request in test harness: ${url}`);
  };

  return { fetchImpl, calls };
}

const noSleep = async (_ms: number): Promise<void> => {
  void _ms;
};

function sleepSpy(): { sleeps: number[]; sleep: (ms: number) => Promise<void> } {
  const sleeps: number[] = [];
  return {
    sleeps,
    sleep: async (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
}

const SIGN = "sk_test_key";

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

describe("claim extraction parsing", () => {
  it("parses claim JSON from fenced blocks, dedupes, drops junk and caps at six", () => {
    const raw =
      "```json\n" +
      JSON.stringify({
        claims: [
          {
            claim: "The Eiffel Tower is 330 metres tall.",
            quote: "  It stands 330 metres tall. ",
            timestamp: "0:10",
          },
          { claim: "the eiffel tower is 330 metres tall", quote: "dupe", timestamp: "00:20" },
          { claim: "Short" },
          { claim: "Humans use only ten percent of their brains.", timestamp: 75 },
          { claim: "Coffee can protect your heart, some studies say.", quote: "", timestamp: "bad" },
          { claim: "Claim number four is a factual sentence.", timestamp: "[01:02:03]" },
          { claim: "Claim number five is another factual sentence." },
          { claim: "Claim number six is one too many for the cap." },
          { claim: "Claim number seven is also beyond the cap." },
          "not an object",
        ],
      }) +
      "\n```";

    const claims = parseClaimList(raw);
    expect(claims).toHaveLength(6);
    expect(claims[0]).toEqual({
      claim: "The Eiffel Tower is 330 metres tall.",
      quote: "It stands 330 metres tall.",
      timestamp: "00:10",
    });
    expect(claims[1]).toEqual({
      claim: "Humans use only ten percent of their brains.",
      quote: "Humans use only ten percent of their brains.",
      timestamp: "01:15",
    });
    expect(claims[2].timestamp).toBeNull();
    expect(claims[2].quote).toBe("Coffee can protect your heart, some studies say.");
    expect(claims[3].timestamp).toBe("1:02:03");
    expect(claims[4].quote).toBe("Claim number five is another factual sentence.");
    expect(claims[5].claim).toBe("Claim number six is one too many for the cap.");
  });

  it("handles chatter around JSON, empty lists and broken shapes", () => {
    expect(
      parseClaimList('Here you go: {"claims":[{"claim":"A checkable claim with enough length."}]} thanks'),
    ).toEqual([
      { claim: "A checkable claim with enough length.", quote: "A checkable claim with enough length.", timestamp: null },
    ]);
    expect(parseClaimList('{"claims":[]}')).toEqual([]);
    expect(parseClaimList('```json\n{"claims":[]}\n```')).toEqual([]);
    expect(() => parseClaimList('{"items":[]}')).toThrowError(/unreadable answer/);
    try {
      parseClaimList("no json at all");
    } catch (error) {
      expect(error).toBeInstanceOf(PollinationsError);
      expect((error as PollinationsError).code).toBe("BAD_CLAIMS");
    }
    expect(parseJsonObject("no json here")).toBeNull();
    expect(parseJsonObject("[1,2,3]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Verdict rules
// ---------------------------------------------------------------------------

function source(id: number): SearchSource {
  return {
    id,
    title: `Source ${id}`,
    url: `https://example.org/${id}`,
    domain: "example.org",
    snippet: `Snippet ${id}`,
  };
}

describe("verdict normalization and source rules", () => {
  it("normalizes verdict words and labels them", () => {
    expect(normalizeVerdict("Supported")).toBe("supported");
    expect(normalizeVerdict("TRUE")).toBe("supported");
    expect(normalizeVerdict("not checkable")).toBe("not_checkable");
    expect(normalizeVerdict("not-checkable")).toBe("not_checkable");
    expect(normalizeVerdict("refuted")).toBe("contradicted");
    expect(normalizeVerdict("mixed")).toBe("unclear");
    expect(normalizeVerdict("banana")).toBeNull();
    expect(normalizeVerdict(undefined)).toBeNull();
    expect(verdictLabel("supported")).toBe("Supported");
    expect(verdictLabel("contradicted")).toBe("Contradicted");
    expect(verdictLabel("unclear")).toBe("Unclear");
    expect(verdictLabel("not_checkable")).toBe("Not checkable");
  });

  it("keeps only real cited search results, in order, without duplicates", () => {
    const results = [source(1), source(2), source(3), source(4)];
    const verdict = finalizeVerdict(
      { verdict: "supported", explanation: "  Source two confirms it.  ", source_ids: [2, 2, 4, 99, 0, -1, "x"] },
      results,
    );
    expect(verdict.verdict).toBe("supported");
    expect(verdict.explanation).toBe("Source two confirms it.");
    expect(verdict.sources.map((s) => s.id)).toEqual([2, 4]);
    expect(verdict.sources.every((s) => results.includes(s))).toBe(true);
    expect(verdict.sourcesNote).toBe("Cited as the basis for this verdict.");

    const stringIds = finalizeVerdict(
      { verdict: "contradicted", explanation: "Nope.", source_ids: ["3"] },
      results,
    );
    expect(stringIds.verdict).toBe("contradicted");
    expect(stringIds.sources.map((s) => s.id)).toEqual([3]);
  });

  it("never allows supported or contradicted without a valid citation", () => {
    const results = [source(1), source(2), source(3), source(4)];
    for (const verdictWord of ["supported", "contradicted"]) {
      const final = finalizeVerdict(
        { verdict: verdictWord, explanation: "I am sure.", source_ids: [99, "abc", 0] },
        results,
      );
      expect(final.verdict).toBe("unclear");
      expect(final.sources.map((s) => s.id)).toEqual([1, 2, 3]);
      expect(final.explanation).toBe("No usable source directly backs this verdict, so it is marked unclear.");
      expect(final.sourcesNote).toBe("Reviewed; none were cited for a conclusive verdict.");
    }
    const noIds = finalizeVerdict({ verdict: "supported" }, results);
    expect(noIds.verdict).toBe("unclear");
    expect(noIds.sources).toHaveLength(3);
  });

  it("forces unclear with no sources when search returned nothing", () => {
    const final = finalizeVerdict(
      { verdict: "supported", explanation: "Trust me.", source_ids: [1] },
      [],
    );
    expect(final.verdict).toBe("unclear");
    expect(final.sources).toEqual([]);
    expect(final.explanation).toBe("No usable web sources were found for this claim.");
    expect(final.sourcesNote).toBe("No usable sources found.");
  });

  it("handles unclear answers with and without cited sources", () => {
    const results = [source(1), source(2), source(3), source(4)];
    const cited = finalizeVerdict(
      { verdict: "unclear", explanation: "Studies disagree.", source_ids: [3] },
      results,
    );
    expect(cited.verdict).toBe("unclear");
    expect(cited.sources.map((s) => s.id)).toEqual([3]);
    expect(cited.sourcesNote).toBe("Reviewed; none were conclusive.");

    const uncited = finalizeVerdict({ verdict: "weird", explanation: "" }, results);
    expect(uncited.verdict).toBe("unclear");
    expect(uncited.sources.map((s) => s.id)).toEqual([1, 2, 3]);
    expect(uncited.explanation).toBe(
      "The sources found do not clearly confirm or contradict this claim.",
    );
    expect(uncited.sourcesNote).toBe("Reviewed; none directly confirm or contradict the claim.");
  });

  it("gives not_checkable no sources even if the model cited some", () => {
    const final = finalizeVerdict(
      { verdict: "not_checkable", explanation: "A matter of taste.", source_ids: [1] },
      [source(1), source(2)],
    );
    expect(final.verdict).toBe("not_checkable");
    expect(final.explanation).toBe("A matter of taste.");
    expect(final.sources).toEqual([]);
    expect(final.sourcesNote).toBe("Not a verifiable factual claim, so no sources apply.");
  });
});

// ---------------------------------------------------------------------------
// Single claim verification
// ---------------------------------------------------------------------------

const EIFFEL_CLAIM: ExtractedClaim = {
  claim: "The Eiffel Tower is 330 metres tall.",
  quote: "It stands 330 metres tall.",
  timestamp: "00:10",
};

const THREE_RESULTS: MockResult[] = [
  { title: "Source One", url: "https://example.org/one", snippet: "One snippet" },
  { title: "Source Two", url: "https://example.org/two", snippet: "Two snippet" },
  { title: "Source Three", url: "https://example.org/three" },
];

describe("verifyClaim", () => {
  it("searches with the claim text and keeps only cited real sources", async () => {
    const harness = createHarness({
      search: () => ({ results: THREE_RESULTS }),
      verdict: () => ({
        verdict: "supported",
        explanation: "  Source two confirms the height.  ",
        source_ids: [2, 2, 99, "x", 0, -1],
      }),
    });
    const out = await verifyClaim({
      apiKey: SIGN,
      claim: EIFFEL_CLAIM,
      fetchImpl: harness.fetchImpl,
      sleep: noSleep,
    });

    expect(out.result.claim).toBe(EIFFEL_CLAIM.claim);
    expect(out.result.quote).toBe(EIFFEL_CLAIM.quote);
    expect(out.result.timestamp).toBe("00:10");
    expect(out.result.verdict).toBe("supported");
    expect(out.result.explanation).toBe("Source two confirms the height.");
    expect(out.result.sources).toHaveLength(1);
    expect(out.result.sources[0]).toMatchObject({
      id: 2,
      title: "Source Two",
      url: "https://example.org/two",
      domain: "example.org",
    });
    expect(out.result.sourcesNote).toBe("Cited as the basis for this verdict.");

    expect(out.usage.searchCalls).toBe(1);
    expect(out.usage.searchCost).toBe(0.007);
    expect(out.usage.verdictCalls).toBe(1);
    expect(out.usage.verdictPromptTokens).toBe(300);
    expect(out.usage.verdictCompletionTokens).toBe(60);
    expect(out.usage.verdictCost).toBeCloseTo(
      300 * PRICES.textPromptPerToken + 60 * PRICES.textCompletionPerToken,
      12,
    );

    const rpc = harness.calls.exaTool[0] as {
      params: { name: string; arguments: { query: string; numResults: number } };
    };
    expect(rpc.params.name).toBe("web_search_exa");
    expect(rpc.params.arguments).toEqual({ query: EIFFEL_CLAIM.claim, numResults: 5 });

    expect(harness.calls.chat).toHaveLength(1);
    const verdictCall = harness.calls.chat[0];
    expect(verdictCall.system).toContain("careful fact-checker");
    expect(verdictCall.user).toContain(`Claim: ${EIFFEL_CLAIM.claim}`);
    expect(verdictCall.user).toContain('Said in the clip: "It stands 330 metres tall."');
    expect(verdictCall.user).toContain("Timestamp: 00:10");
    expect(verdictCall.user).toContain("[2] Source Two");
    expect(verdictCall.user).toContain("URL: https://example.org/two");
    expect(verdictCall.user).toContain("[3] Source Three");
    expect(harness.calls.auth.every((value) => value === `Bearer ${SIGN}`)).toBe(true);
  });

  it("returns unclear without calling the verdict model when search has no results", async () => {
    const harness = createHarness({
      search: () => ({ results: [] }),
      verdict: () => {
        throw new Error("the verdict model must not run without search results");
      },
    });
    const out = await verifyClaim({
      apiKey: SIGN,
      claim: EIFFEL_CLAIM,
      fetchImpl: harness.fetchImpl,
      sleep: noSleep,
    });
    expect(out.result.verdict).toBe("unclear");
    expect(out.result.sources).toEqual([]);
    expect(out.result.explanation).toBe("No usable web sources were found for this claim.");
    expect(out.result.sourcesNote).toBe("No usable sources found.");
    expect(harness.calls.chat).toHaveLength(0);
    expect(harness.calls.exaTool).toHaveLength(1);
    expect(out.usage.searchCalls).toBe(1);
    expect(out.usage.searchCost).toBe(0.007);
    expect(out.usage.verdictCalls).toBe(0);
  });

  it("downgrades an uncited supported answer to unclear with reviewed sources", async () => {
    const harness = createHarness({
      search: () => ({ results: THREE_RESULTS }),
      verdict: () => ({ verdict: "supported", explanation: "I think so.", source_ids: [99, "abc"] }),
    });
    const out = await verifyClaim({
      apiKey: SIGN,
      claim: EIFFEL_CLAIM,
      fetchImpl: harness.fetchImpl,
      sleep: noSleep,
    });
    expect(out.result.verdict).toBe("unclear");
    expect(out.result.explanation).toBe(
      "No usable source directly backs this verdict, so it is marked unclear.",
    );
    expect(out.result.sources.map((s) => s.url)).toEqual(THREE_RESULTS.map((r) => r.url));
    expect(out.result.sourcesNote).toBe("Reviewed; none were cited for a conclusive verdict.");
  });

  it("turns a failed search into unclear after one retry, without a verdict call", async () => {
    const harness = createHarness({
      search: () => errorEnvelope(500, "UPSTREAM", "search is down"),
    });
    const spy = sleepSpy();
    const out = await verifyClaim({
      apiKey: SIGN,
      claim: EIFFEL_CLAIM,
      fetchImpl: harness.fetchImpl,
      sleep: spy.sleep,
    });
    expect(out.result.verdict).toBe("unclear");
    expect(out.result.sources).toEqual([]);
    expect(out.result.explanation).toBe(
      "Web search was unavailable for this claim, so it could not be checked.",
    );
    expect(out.result.sourcesNote).toBe("No usable sources found: the search did not complete.");
    expect(harness.calls.chat).toHaveLength(0);
    // The whole search handshake is retried once after a 500 on tools/call.
    expect(harness.calls.exaMethods).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
    expect(spy.sleeps).toEqual([400]);
    expect(out.usage.searchCalls).toBe(1);
    expect(out.usage.searchCost).toBe(0);
    expect(out.usage.verdictCalls).toBe(0);
  });

  it("aborts on 402 during search, without retrying", async () => {
    const harness = createHarness({
      search: () => errorEnvelope(402, "INSUFFICIENT_BALANCE", "No balance"),
    });
    const spy = sleepSpy();
    let caught: unknown;
    try {
      await verifyClaim({ apiKey: SIGN, claim: EIFFEL_CLAIM, fetchImpl: harness.fetchImpl, sleep: spy.sleep });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PollinationsError);
    expect((caught as PollinationsError).status).toBe(402);
    expect((caught as PollinationsError).code).toBe("INSUFFICIENT_BALANCE");
    expect(spy.sleeps).toEqual([]);
    expect(harness.calls.chat).toHaveLength(0);
    expect(harness.calls.exaMethods).toEqual(["initialize", "notifications/initialized", "tools/call"]);
  });

  it("turns a failing verdict model into unclear with reviewed sources", async () => {
    const harness = createHarness({
      search: () => ({ results: THREE_RESULTS }),
      chatIntercept: () => errorEnvelope(503, "UPSTREAM", "model down"),
    });
    const spy = sleepSpy();
    const out = await verifyClaim({
      apiKey: SIGN,
      claim: EIFFEL_CLAIM,
      fetchImpl: harness.fetchImpl,
      sleep: spy.sleep,
    });
    expect(out.result.verdict).toBe("unclear");
    expect(out.result.sources).toHaveLength(3);
    expect(out.result.explanation).toBe(
      "The check model did not return an answer, so this claim stays unclear.",
    );
    expect(out.result.sourcesNote).toBe("Reviewed; no verdict was reached.");
    expect(out.usage.searchCalls).toBe(1);
    expect(out.usage.searchCost).toBe(0.007);
    expect(out.usage.verdictCalls).toBe(0);
    expect(out.usage.verdictPromptTokens).toBe(0);
    expect(out.usage.verdictCost).toBe(0);
    expect(harness.calls.chat).toHaveLength(2);
    expect(spy.sleeps).toEqual([400]);
  });

  it("aborts on a 402 verdict error", async () => {
    const harness = createHarness({
      search: () => ({ results: THREE_RESULTS }),
      chatIntercept: () => errorEnvelope(402, "KEY_BUDGET_EXHAUSTED", "Budget used up"),
    });
    await expect(
      verifyClaim({ apiKey: SIGN, claim: EIFFEL_CLAIM, fetchImpl: harness.fetchImpl, sleep: noSleep }),
    ).rejects.toMatchObject({ status: 402, code: "KEY_BUDGET_EXHAUSTED" });
    expect(harness.calls.chat).toHaveLength(1);
  });

  it("handles unreadable model answers and not_checkable verdicts", async () => {
    const unreadable = createHarness({
      search: () => ({ results: THREE_RESULTS }),
      verdict: () => "I cannot produce JSON today.",
    });
    const out = await verifyClaim({
      apiKey: SIGN,
      claim: EIFFEL_CLAIM,
      fetchImpl: unreadable.fetchImpl,
      sleep: noSleep,
    });
    expect(out.result.verdict).toBe("unclear");
    expect(out.result.sources).toHaveLength(3);
    expect(out.result.explanation).toBe(
      "The check model returned an unreadable answer, so this claim stays unclear.",
    );
    expect(out.result.sourcesNote).toBe("Reviewed; no verdict was reached.");
    expect(out.usage.verdictCalls).toBe(1);
    expect(out.usage.verdictPromptTokens).toBe(300);

    const opinion = createHarness({
      search: () => ({ results: THREE_RESULTS }),
      verdict: () => ({ verdict: "not checkable", explanation: "An opinion, not a fact.", source_ids: [1] }),
    });
    const opinionOut = await verifyClaim({
      apiKey: SIGN,
      claim: EIFFEL_CLAIM,
      fetchImpl: opinion.fetchImpl,
      sleep: noSleep,
    });
    expect(opinionOut.result.verdict).toBe("not_checkable");
    expect(opinionOut.result.sources).toEqual([]);
    expect(opinionOut.result.explanation).toBe("An opinion, not a fact.");
    expect(opinionOut.result.sourcesNote).toBe("Not a verifiable factual claim, so no sources apply.");
  });
});

// ---------------------------------------------------------------------------
// Full checks
// ---------------------------------------------------------------------------

const PASTED_TRANSCRIPT = [
  "[00:10] HOST: The Eiffel Tower is 330 metres tall.",
  "[00:20] HOST: The Great Wall is visible from the Moon.",
  "[00:30] GUEST: Coffee is great.",
].join("\n");

describe("runCheck with a pasted transcript", () => {
  it("extracts claims, searches each one and reports verdicts with sources and usage", async () => {
    const harness = createHarness({
      claims: [
        {
          claim: "The Eiffel Tower is 330 metres tall.",
          quote: "The Eiffel Tower is 330 metres tall.",
          timestamp: "00:10",
        },
        {
          claim: "The Great Wall is visible from the Moon.",
          quote: "The Great Wall is visible from the Moon",
          timestamp: null,
        },
      ],
      search: (query) =>
        query.includes("Eiffel")
          ? {
              results: [
                {
                  title: "Eiffel Tower - Wikipedia",
                  url: "https://en.wikipedia.org/wiki/Eiffel_Tower",
                  snippet: "The tower is 330 metres tall.",
                },
                { title: "Other page", url: "https://example.org/eiffel", snippet: "Other." },
              ],
            }
          : { results: [] },
      verdict: () => ({
        verdict: "supported",
        explanation: "The cited page gives 330 metres.",
        source_ids: [1],
      }),
    });
    const events: ProgressEvent[] = [];
    const outcome = await runCheck({
      apiKey: SIGN,
      input: { kind: "text", text: PASTED_TRANSCRIPT },
      fetchImpl: harness.fetchImpl,
      sleep: noSleep,
      onProgress: (event) => events.push(event),
    });

    expect(outcome.sourceLabel).toBe("Pasted transcript");
    expect(outcome.transcriptText).toBe(PASTED_TRANSCRIPT);
    expect(outcome.truncated).toBe(false);
    expect(outcome.durationSec).toBeUndefined();
    expect(outcome.claims).toHaveLength(2);

    const [first, second] = outcome.claims;
    expect(first.verdict).toBe("supported");
    expect(first.timestamp).toBe("00:10");
    expect(first.explanation).toBe("The cited page gives 330 metres.");
    expect(first.sources).toHaveLength(1);
    expect(first.sources[0]).toMatchObject({
      title: "Eiffel Tower - Wikipedia",
      url: "https://en.wikipedia.org/wiki/Eiffel_Tower",
      domain: "en.wikipedia.org",
    });

    expect(second.verdict).toBe("unclear");
    expect(second.sources).toEqual([]);
    expect(second.explanation).toBe("No usable web sources were found for this claim.");
    expect(second.sourcesNote).toBe("No usable sources found.");
    expect(second.timestamp).toBe("00:20");

    const { usage } = outcome;
    expect(usage.calls).toBe(4);
    expect(usage.searchCount).toBe(2);
    expect(usage.searchCost).toBeCloseTo(0.014, 12);
    expect(usage.sttSeconds).toBe(0);
    expect(usage.sttCost).toBe(0);
    expect(usage.extractPromptTokens).toBe(1200);
    expect(usage.extractCompletionTokens).toBe(150);
    expect(usage.verdictPromptTokens).toBe(300);
    expect(usage.verdictCompletionTokens).toBe(60);
    const extractCost = 1200 * PRICES.textPromptPerToken + 150 * PRICES.textCompletionPerToken;
    const verdictCost = 300 * PRICES.textPromptPerToken + 60 * PRICES.textCompletionPerToken;
    expect(usage.extractCost).toBeCloseTo(extractCost, 12);
    expect(usage.verdictCost).toBeCloseTo(verdictCost, 12);
    expect(usage.totalCost).toBeCloseTo(extractCost + verdictCost + 0.014, 12);
    expect(formatUsd(roundUpCents(usage.totalCost))).toBe("$0.02");

    // Only the Eiffel claim reached the verdict model.
    expect(harness.calls.chat).toHaveLength(2);
    expect(harness.calls.chat.filter((call) => call.system.includes("claim desk"))).toHaveLength(1);
    expect(harness.calls.exaTool).toHaveLength(2);
    expect(harness.calls.auth.every((value) => value === `Bearer ${SIGN}`)).toBe(true);

    const extraction = harness.calls.chat[0];
    expect(extraction.user).toContain(PASTED_TRANSCRIPT);
    expect(extraction.body.model).toBe(MODELS.text);
    expect(extraction.body.response_format).toEqual({ type: "json_object" });
    expect(extraction.body.reasoning_effort).toBe("low");
    expect(extraction.body.max_completion_tokens).toBe(1600);
    const verdictCall = harness.calls.chat[1];
    expect(verdictCall.user).toContain("URL: https://en.wikipedia.org/wiki/Eiffel_Tower");
    expect(verdictCall.user).toContain("URL: https://example.org/eiffel");

    // Progress: monotonic calls and spend, claim counts while checking, final done event.
    expect(events.length).toBeGreaterThan(4);
    for (let i = 1; i < events.length; i++) {
      expect(events[i].calls).toBeGreaterThanOrEqual(events[i - 1].calls);
      expect(events[i].spend).toBeGreaterThanOrEqual(events[i - 1].spend);
    }
    expect(events.some((event) => event.stage === "extract" && event.status === "active")).toBe(true);
    expect(
      events.some(
        (event) => event.stage === "check" && event.claimIndex === 2 && event.claimCount === 2,
      ),
    ).toBe(true);
    expect(events.some((event) => event.message === "Found 2 checkable claims.")).toBe(true);
    const last = events[events.length - 1];
    expect(last).toMatchObject({ stage: "done", status: "done", progress: 1, calls: 4 });
    expect(last.spend).toBeCloseTo(usage.totalCost, 12);
  });

  it("returns an empty result without searching when there are no checkable claims", async () => {
    const harness = createHarness({ claims: [] });
    const events: ProgressEvent[] = [];
    const outcome = await runCheck({
      apiKey: SIGN,
      input: { kind: "text", text: PASTED_TRANSCRIPT },
      fetchImpl: harness.fetchImpl,
      sleep: noSleep,
      onProgress: (event) => events.push(event),
    });
    expect(outcome.claims).toEqual([]);
    expect(outcome.usage.calls).toBe(1);
    expect(outcome.usage.searchCount).toBe(0);
    expect(outcome.usage.sttSeconds).toBe(0);
    expect(harness.calls.exaMethods).toEqual([]);
    expect(harness.calls.chat).toHaveLength(1);
    expect(events[events.length - 1].message).toBe(
      "Check complete. No checkable claims were found.",
    );
    expect(outcome.usage.extractCost).toBeCloseTo(
      1200 * PRICES.textPromptPerToken + 150 * PRICES.textCompletionPerToken,
      12,
    );
    expect(formatUsd(roundUpCents(outcome.usage.totalCost))).toBe("$0.01");
  });

  it("rejects short and oversized transcripts before any API call", async () => {
    const shortHarness = createHarness();
    await expect(
      runCheck({
        apiKey: SIGN,
        input: { kind: "text", text: "Too short." },
        fetchImpl: shortHarness.fetchImpl,
        sleep: noSleep,
      }),
    ).rejects.toMatchObject({ status: 400, code: "INPUT_TOO_SHORT" });
    expect(shortHarness.calls.auth).toEqual([]);

    const longHarness = createHarness();
    let caught: unknown;
    try {
      await runCheck({
        apiKey: SIGN,
        input: { kind: "text", text: "x".repeat(14001) },
        fetchImpl: longHarness.fetchImpl,
        sleep: noSleep,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PollinationsError);
    expect((caught as PollinationsError).code).toBe("INPUT_TOO_LONG");
    expect((caught as PollinationsError).message).toContain("14,001 characters");
    expect((caught as PollinationsError).message).toContain("14,000");
    expect(longHarness.calls.auth).toEqual([]);
  });

  it("aborts the whole run on 402 insufficient balance", async () => {
    const harness = createHarness({
      chatIntercept: () => errorEnvelope(402, "INSUFFICIENT_BALANCE", "Insufficient balance."),
    });
    let caught: unknown;
    try {
      await runCheck({
        apiKey: SIGN,
        input: { kind: "text", text: PASTED_TRANSCRIPT },
        fetchImpl: harness.fetchImpl,
        sleep: noSleep,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PollinationsError);
    expect((caught as PollinationsError).status).toBe(402);
    expect(friendlyError(caught)).toContain("balance can");
    expect(harness.calls.chat).toHaveLength(1);
    expect(harness.calls.exaMethods).toEqual([]);
  });

  it("retries a rate-limited claim extraction once", async () => {
    let extractAttempts = 0;
    const harness = createHarness({
      claims: [],
      chatIntercept: (system) => {
        if (system.includes("claim desk")) {
          extractAttempts += 1;
          if (extractAttempts === 1) {
            return errorEnvelope(429, "RATE_LIMIT_EXCEEDED", "Slow down", { "retry-after": "2" });
          }
        }
        return null;
      },
    });
    const spy = sleepSpy();
    const outcome = await runCheck({
      apiKey: SIGN,
      input: { kind: "text", text: PASTED_TRANSCRIPT },
      fetchImpl: harness.fetchImpl,
      sleep: spy.sleep,
    });
    expect(outcome.claims).toEqual([]);
    expect(extractAttempts).toBe(2);
    expect(spy.sleeps).toEqual([2000]);
    expect(harness.calls.chat).toHaveLength(2);
    expect(outcome.usage.calls).toBe(1);
  });

  it("keeps going when one claim's verdict model fails, marking only that claim unclear", async () => {
    const harness = createHarness({
      claims: [
        {
          claim: "Alpha made a claim that the sky is green.",
          quote: "Alpha made a claim that the sky is green.",
        },
        {
          claim: "Beta made a claim that water is wet.",
          quote: "Beta made a claim that water is wet.",
        },
      ],
      search: () => ({
        results: [
          { title: "Source A", url: "https://example.org/a", snippet: "A." },
          { title: "Source B", url: "https://example.org/b", snippet: "B." },
        ],
      }),
      verdict: (user) =>
        user.includes("Alpha")
          ? errorEnvelope(503, "UPSTREAM", "model down")
          : { verdict: "supported", explanation: "Source B confirms it.", source_ids: [2] },
    });
    const spy = sleepSpy();
    const transcript = "Alpha made a claim that the sky is green. Beta made a claim that water is wet.";
    const outcome = await runCheck({
      apiKey: SIGN,
      input: { kind: "text", text: transcript },
      fetchImpl: harness.fetchImpl,
      sleep: spy.sleep,
    });
    expect(outcome.claims).toHaveLength(2);
    const [alpha, beta] = outcome.claims;
    expect(alpha.verdict).toBe("unclear");
    expect(alpha.sources).toHaveLength(2);
    expect(alpha.explanation).toBe("The check model did not return an answer, so this claim stays unclear.");
    expect(beta.verdict).toBe("supported");
    expect(beta.sources.map((s) => s.url)).toEqual(["https://example.org/b"]);
    expect(spy.sleeps).toEqual([400]);
    expect(harness.calls.chat).toHaveLength(4);
    const { usage } = outcome;
    expect(usage.calls).toBe(4);
    expect(usage.searchCount).toBe(2);
    expect(usage.searchCost).toBeCloseTo(0.014, 12);
    expect(usage.verdictPromptTokens).toBe(300);
    expect(usage.verdictCompletionTokens).toBe(60);
    expect(usage.verdictCost).toBeCloseTo(
      300 * PRICES.textPromptPerToken + 60 * PRICES.textCompletionPerToken,
      12,
    );
  });
});

describe("runCheck with media", () => {
  it("transcribes audio, keeps timestamps for the claim finder and derives missing ones", async () => {
    const harness = createHarness({
      claims: [
        {
          claim: "It was completed in 1889.",
          quote: "It was completed in 1889.",
          timestamp: null,
        },
      ],
      search: () => ({
        results: [
          {
            title: "Eiffel Tower - Wikipedia",
            url: "https://en.wikipedia.org/wiki/Eiffel_Tower",
            snippet: "Completed in 1889.",
          },
        ],
      }),
      verdict: () => ({
        verdict: "supported",
        explanation: "The source gives 1889 as the completion year.",
        source_ids: [1],
      }),
    });
    const events: ProgressEvent[] = [];
    const file = new Blob([new Uint8Array(44)], { type: "audio/wav" });
    const outcome = await runCheck({
      apiKey: SIGN,
      input: { kind: "media", mediaKind: "audio", file, filename: "clip.wav", durationSec: 11 },
      fetchImpl: harness.fetchImpl,
      sleep: noSleep,
      onProgress: (event) => events.push(event),
    });

    expect(harness.calls.stt).toHaveLength(1);
    const form = harness.calls.stt[0];
    expect(form.get("model")).toBe(MODELS.stt);
    expect(form.get("response_format")).toBe("verbose_json");
    expect((form.get("file") as File).name).toBe("clip.wav");

    expect(outcome.sourceLabel).toBe("Audio: clip.wav");
    expect(outcome.durationSec).toBe(11);
    expect(outcome.transcriptText).toBe(
      "The Eiffel Tower is 330 metres tall. It was completed in 1889.",
    );
    expect(outcome.truncated).toBe(false);
    expect(outcome.claims).toHaveLength(1);
    expect(outcome.claims[0].verdict).toBe("supported");
    expect(outcome.claims[0].timestamp).toBe("00:06");
    expect(outcome.claims[0].sources[0].url).toBe("https://en.wikipedia.org/wiki/Eiffel_Tower");

    const extraction = harness.calls.chat[0];
    expect(extraction.system).toContain("claim desk");
    expect(extraction.user).toContain("[00:00] The Eiffel Tower is 330 metres tall.");
    expect(extraction.user).toContain("[00:06] It was completed in 1889.");

    const { usage } = outcome;
    expect(usage.calls).toBe(4);
    expect(usage.sttSeconds).toBe(11);
    expect(usage.sttCost).toBeCloseTo(11 * PRICES.sttPerSecond, 12);
    expect(usage.searchCount).toBe(1);
    expect(usage.searchCost).toBe(0.007);
    expect(usage.extractPromptTokens).toBe(1200);
    expect(usage.verdictPromptTokens).toBe(300);
    const expectedTotal =
      11 * PRICES.sttPerSecond +
      0.007 +
      1200 * PRICES.textPromptPerToken +
      150 * PRICES.textCompletionPerToken +
      300 * PRICES.textPromptPerToken +
      60 * PRICES.textCompletionPerToken;
    expect(usage.totalCost).toBeCloseTo(expectedTotal, 12);

    expect(events[0]).toMatchObject({ stage: "prepare", status: "active" });
    expect(events.some((event) => event.stage === "prepare" && event.status === "done")).toBe(true);
    expect(
      events.some((event) => event.stage === "transcribe" && event.message === "Transcribing audio with Pollinations…"),
    ).toBe(true);
    const transcribeDone = events.find(
      (event) => event.stage === "transcribe" && event.status === "done",
    );
    expect(transcribeDone?.calls).toBe(1);
    expect(transcribeDone?.spend).toBeCloseTo(11 * PRICES.sttPerSecond, 12);
    expect(events[events.length - 1]).toMatchObject({ stage: "done", status: "done", calls: 4, progress: 1 });
  });

  it("cuts very long timestamped transcripts before sending them to the model", async () => {
    const segments = Array.from({ length: 300 }, (_, index) => ({
      id: index,
      start: index * 2,
      end: index * 2 + 1.5,
      text: `Segment ${index} ${"filler words ".repeat(6)}`,
    }));
    segments[299].text = `Segment 299 FINALMARKER ${"filler words ".repeat(6)}`;
    const harness = createHarness({
      claims: [],
      transcribe: {
        text: "Full transcript text from the server.",
        segments,
        duration: 600,
        usage: { type: "duration", seconds: 600 },
      },
    });
    const file = new Blob([new Uint8Array(44)], { type: "audio/wav" });
    const outcome = await runCheck({
      apiKey: SIGN,
      input: { kind: "media", mediaKind: "audio", file, filename: "long.wav", durationSec: 600 },
      fetchImpl: harness.fetchImpl,
      sleep: noSleep,
    });
    expect(outcome.truncated).toBe(true);
    expect(outcome.transcriptText).toBe("Full transcript text from the server.");
    expect(outcome.durationSec).toBe(600);
    expect(outcome.usage.sttSeconds).toBe(600);
    expect(outcome.usage.calls).toBe(2);
    const extraction = harness.calls.chat[0];
    expect(extraction.user).toContain("[00:00] Segment 0 ");
    expect(extraction.user).not.toContain("FINALMARKER");
    expect(extraction.user.length).toBeLessThan(17000);
    const expectedTotal =
      600 * PRICES.sttPerSecond +
      1200 * PRICES.textPromptPerToken +
      150 * PRICES.textCompletionPerToken;
    expect(outcome.usage.totalCost).toBeCloseTo(expectedTotal, 12);
  });
});

// ---------------------------------------------------------------------------
// Estimates, usage lines and copy text
// ---------------------------------------------------------------------------

describe("cost estimates and presentation helpers", () => {
  it("estimates worst-case cost and rounds up to whole cents", () => {
    const audio = estimateRun({ audioSeconds: 720 });
    expect(audio.claimCount).toBe(6);
    expect(audio.stt).toBeCloseTo(720 * PRICES.sttPerSecond, 10);
    expect(audio.stt).toBeCloseTo(0.02, 6);
    expect(audio.searches).toBeCloseTo(0.042, 10);
    expect(audio.total).toBeCloseTo(
      audio.stt + audio.extraction + audio.searches + audio.verdicts,
      12,
    );
    expect(roundUpCents(audio.total)).toBe(0.07);
    expect(formatUsd(roundUpCents(audio.total))).toBe("$0.07");

    const text = estimateRun({ transcriptChars: 14000 });
    expect(text.stt).toBe(0);
    expect(text.total).toBeLessThan(audio.total);
    expect(roundUpCents(text.total)).toBe(0.05);
    expect(formatUsd(roundUpCents(text.total))).toBe("$0.05");

    const empty = estimateRun({});
    expect(empty.stt).toBe(0);
    expect(empty.claimCount).toBe(6);
    expect(roundUpCents(empty.total)).toBe(0.05);
  });

  it("builds usage lines from real usage only", () => {
    const usage: UsageSummary = {
      sttSeconds: 60,
      sttCost: 0.00166666668,
      extractPromptTokens: 800,
      extractCompletionTokens: 120,
      extractCost: 0.0002325,
      searchCount: 2,
      searchCost: 0.014,
      verdictPromptTokens: 310,
      verdictCompletionTokens: 60,
      verdictCost: 0.00010275,
      calls: 7,
      totalCost: 0.016,
    };
    const lines = usageLines(usage);
    expect(lines.map((line) => line.label)).toEqual([
      "Transcription",
      "Claim finding",
      "Web search",
      "Verdicts",
    ]);
    expect(lines[0].detail).toBe(`01:00 of audio · ${MODELS.stt}`);
    expect(lines[1].detail).toBe(`920 tokens · ${MODELS.text}`);
    expect(lines[2].detail).toBe("2 Exa searches · Pollinations MCP");
    expect(lines[3].detail).toBe(`370 tokens · ${MODELS.text}`);
    expect(lines.reduce((sum, line) => sum + line.cost, 0)).toBeCloseTo(
      usage.sttCost + usage.extractCost + usage.searchCost + usage.verdictCost,
      12,
    );
    expect(usageLines(emptyUsage())).toEqual([]);

    const searchOnly = usageLines({
      ...usage,
      sttSeconds: 0,
      sttCost: 0,
      extractPromptTokens: 0,
      extractCompletionTokens: 0,
      extractCost: 0,
      verdictPromptTokens: 0,
      verdictCompletionTokens: 0,
      verdictCost: 0,
      searchCount: 1,
    });
    expect(searchOnly.map((line) => line.label)).toEqual(["Web search"]);
    expect(searchOnly[0].detail).toBe("1 Exa search · Pollinations MCP");
  });

  it("copies claim, verdict, explanation and only real sources", () => {
    const claim: ClaimResult = {
      claim: "The Eiffel Tower is 330 metres tall.",
      quote: "It stands 330 metres tall.",
      timestamp: "00:10",
      verdict: "supported",
      explanation: "The cited page gives 330 metres.",
      sources: [
        {
          id: 1,
          title: "Eiffel Tower - Wikipedia",
          url: "https://en.wikipedia.org/wiki/Eiffel_Tower",
          domain: "en.wikipedia.org",
          snippet: "330 metres.",
        },
      ],
      sourcesNote: "Cited as the basis for this verdict.",
    };
    expect(buildCopyText(claim)).toBe(
      [
        "Claim: The Eiffel Tower is 330 metres tall.",
        "Verdict: Supported",
        "Timestamp: 00:10",
        "Why: The cited page gives 330 metres.",
        "Sources:",
        "- Eiffel Tower - Wikipedia — https://en.wikipedia.org/wiki/Eiffel_Tower",
      ].join("\n"),
    );
    const demoText = buildCopyText(claim, { demo: true });
    expect(demoText.startsWith("EXAMPLE DEMO — canned sample result (not a live check)\n\n")).toBe(
      true,
    );
    expect(demoText).toContain("Verdict: Supported");

    const noSources: ClaimResult = {
      ...claim,
      verdict: "unclear",
      timestamp: null,
      explanation: "No usable web sources were found for this claim.",
      sources: [],
      sourcesNote: "No usable sources found.",
    };
    expect(buildCopyText(noSources)).toBe(
      [
        "Claim: The Eiffel Tower is 330 metres tall.",
        "Verdict: Unclear",
        "Why: No usable web sources were found for this claim.",
        "Sources: none usable (No usable sources found.)",
      ].join("\n"),
    );
  });
});
