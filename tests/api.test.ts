import { describe, expect, it } from "vitest";
import {
  chatJson,
  errorFromResponse,
  friendlyError,
  getBalance,
  parseExaResults,
  parseTranscriptionBody,
  PollinationsError,
  readJsonRpc,
  searchWeb,
  transcribeAudio,
} from "../src/api";
import { MODELS, PRICES } from "../src/config";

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

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function sseResponse(id: number, text: string, costHeader: string | null = "0.007"): Response {
  const data = JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }] },
  });
  const headers: Record<string, string> = { "content-type": "text/event-stream" };
  if (costHeader !== null) headers["x-pollinations-mcp-cost"] = costHeader;
  return new Response(`event: message\ndata: ${data}\n\n`, { status: 200, headers });
}

const EXA_TEXT = [
  "Title: Eiffel Tower - Wikipedia",
  "URL: https://en.wikipedia.org/wiki/Eiffel_Tower",
  "Highlights:",
  "The tower is 330 metres tall.",
].join("\n");

describe("transcription API", () => {
  it("sends multipart audio to the standard model and parses verbose_json", async () => {
    const captured: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      captured.push({ url: urlOf(input), init });
      return jsonResponse({
        text: "  Hello world.  ",
        language: "en",
        duration: 12.5,
        segments: [
          { id: 0, start: 0, end: 5, text: " Hello world. " },
          { id: 1, start: "bad", end: 9, text: "skip" },
          { id: 2, start: 5, end: 6, text: "   " },
        ],
        usage: { type: "duration", seconds: 12.5 },
      });
    };
    const audio = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/wav" });
    const result = await transcribeAudio({
      apiKey: "sk_test_key",
      audio,
      filename: "clip.wav",
      durationHintSec: 12,
      fetchImpl,
    });

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe("https://gen.pollinations.ai/v1/audio/transcriptions");
    expect(captured[0].init?.method).toBe("POST");
    expect(captured[0].init?.headers).toEqual({
      Authorization: "Bearer sk_test_key",
      Accept: "application/json",
    });
    const form = captured[0].init?.body;
    expect(form).toBeInstanceOf(FormData);
    const fields = form as FormData;
    expect(fields.get("model")).toBe(MODELS.stt);
    expect(fields.get("response_format")).toBe("verbose_json");
    const file = fields.get("file") as File;
    expect(file.name).toBe("clip.wav");
    expect(file.size).toBe(4);

    expect(result.text).toBe("Hello world.");
    expect(result.language).toBe("en");
    expect(result.segments).toEqual([{ start: 0, end: 5, text: "Hello world." }]);
    expect(result.seconds).toBe(12.5);
    expect(result.durationSec).toBe(12.5);
    expect(result.cost).toBeCloseTo(12.5 * PRICES.sttPerSecond, 12);
  });

  it("handles plain json bodies and duration fallbacks", () => {
    const withDuration = parseTranscriptionBody({ text: "Hi there.", duration: 5, usage: {} });
    expect(withDuration.segments).toEqual([]);
    expect(withDuration.seconds).toBe(5);
    expect(withDuration.cost).toBeCloseTo(5 * PRICES.sttPerSecond, 12);

    const hintOnly = parseTranscriptionBody({ text: "Hi there." }, 9);
    expect(hintOnly.seconds).toBe(9);
    expect(hintOnly.durationSec).toBe(9);
    expect(hintOnly.cost).toBeCloseTo(9 * PRICES.sttPerSecond, 12);
  });

  it("rejects an empty transcript with a clear error", () => {
    try {
      parseTranscriptionBody({ text: "   ", segments: [] });
      throw new Error("expected parseTranscriptionBody to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(PollinationsError);
      const typed = error as PollinationsError;
      expect(typed.status).toBe(422);
      expect(typed.code).toBe("EMPTY_TRANSCRIPT");
      expect(typed.message).toBe("No speech was found in this audio.");
    }
  });
});

describe("chat JSON API", () => {
  it("uses the standard text model with JSON mode and reports token costs", async () => {
    const captured: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      captured.push({ url: urlOf(input), init });
      return jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: '{"claims":[]}' },
          },
        ],
        usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
      });
    };

    const result = await chatJson({
      apiKey: "sk_test_key",
      system: "system prompt",
      user: "user prompt",
      maxCompletionTokens: 777,
      fetchImpl,
    });

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe("https://gen.pollinations.ai/v1/chat/completions");
    const headers = captured[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk_test_key");
    expect(headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(String(captured[0].init?.body)) as Record<string, unknown>;
    expect(body.model).toBe(MODELS.text);
    expect(body.messages).toEqual([
      { role: "system", content: "system prompt" },
      { role: "user", content: "user prompt" },
    ]);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.reasoning_effort).toBe("low");
    expect(body.max_completion_tokens).toBe(777);

    expect(result.content).toBe('{"claims":[]}');
    expect(result.promptTokens).toBe(1000);
    expect(result.completionTokens).toBe(200);
    expect(result.cost).toBeCloseTo(
      1000 * PRICES.textPromptPerToken + 200 * PRICES.textCompletionPerToken,
      12,
    );
  });

  it("joins array content and rejects empty or truncated answers", async () => {
    const partsFetch: typeof fetch = async () =>
      jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: [
                { type: "text", text: '{"a":' },
                { type: "text", text: "1}" },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      });
    const joined = await chatJson({
      apiKey: "sk",
      system: "s",
      user: "u",
      fetchImpl: partsFetch,
    });
    expect(joined.content).toBe('{"a":1}');

    const lengthFetch: typeof fetch = async () =>
      jsonResponse({
        choices: [{ finish_reason: "length", message: { content: "" } }],
        usage: {},
      });
    await expect(
      chatJson({ apiKey: "sk", system: "s", user: "u", fetchImpl: lengthFetch, retries: 0 }),
    ).rejects.toMatchObject({ status: 502, code: "TRUNCATED" });

    const emptyFetch: typeof fetch = async () =>
      jsonResponse({
        choices: [{ finish_reason: "stop", message: { content: "  " } }],
        usage: {},
      });
    await expect(
      chatJson({ apiKey: "sk", system: "s", user: "u", fetchImpl: emptyFetch, retries: 0 }),
    ).rejects.toMatchObject({ status: 502, code: "EMPTY_ANSWER" });
  });

  it("does not retry a 402 balance error and explains it plainly", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return errorEnvelope(402, "INSUFFICIENT_BALANCE", "Insufficient balance.");
    };
    let caught: unknown;
    try {
      await chatJson({
        apiKey: "sk",
        system: "s",
        user: "u",
        fetchImpl,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PollinationsError);
    const typed = caught as PollinationsError;
    expect(typed.status).toBe(402);
    expect(typed.code).toBe("INSUFFICIENT_BALANCE");
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(friendlyError(caught)).toContain("balance");
  });

  it("retries a 429 once, honoring Retry-After", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return errorEnvelope(429, "RATE_LIMIT_EXCEEDED", "Slow down", { "retry-after": "2" });
      }
      return jsonResponse({
        choices: [{ finish_reason: "stop", message: { content: "{}" } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    };
    const result = await chatJson({
      apiKey: "sk",
      system: "s",
      user: "u",
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([2000]);
    expect(result.content).toBe("{}");
  });

  it("gives up after one retry and maps 429, 5xx, and network failures", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };

    let rateCalls = 0;
    const rateFetch: typeof fetch = async () => {
      rateCalls += 1;
      return errorEnvelope(429, "RATE_LIMIT_EXCEEDED", "Slow down", { "retry-after": "0" });
    };
    let rateError: unknown;
    try {
      await chatJson({ apiKey: "sk", system: "s", user: "u", fetchImpl: rateFetch, sleep });
    } catch (error) {
      rateError = error;
    }
    expect(rateError).toBeInstanceOf(PollinationsError);
    expect((rateError as PollinationsError).status).toBe(429);
    expect(rateCalls).toBe(2);
    expect(sleeps).toEqual([250]);
    expect(friendlyError(rateError)).toContain("rate limit");

    const downFetch: typeof fetch = async () =>
      errorEnvelope(503, "UPSTREAM", "Service unavailable");
    let downError: unknown;
    try {
      await chatJson({ apiKey: "sk", system: "s", user: "u", fetchImpl: downFetch, sleep });
    } catch (error) {
      downError = error;
    }
    expect((downError as PollinationsError).status).toBe(503);
    expect(sleeps).toEqual([250, 400]);
    expect(friendlyError(downError)).toContain("temporarily unavailable");

    const networkFetch: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    let networkError: unknown;
    try {
      await chatJson({
        apiKey: "sk",
        system: "s",
        user: "u",
        fetchImpl: networkFetch,
        sleep,
        retries: 0,
      });
    } catch (error) {
      networkError = error;
    }
    expect(networkError).toBeInstanceOf(PollinationsError);
    expect((networkError as PollinationsError).status).toBe(0);
    expect((networkError as PollinationsError).code).toBe("NETWORK");
    expect(friendlyError(networkError)).toBe(
      "Could not reach Pollinations. Check your internet connection and try again.",
    );
  });

  it("extracts code and message from the Pollinations error envelope", () => {
    const envelope = JSON.stringify({
      status: 402,
      success: false,
      error: { code: "KEY_BUDGET_EXHAUSTED", message: "Budget exhausted" },
    });
    const response = new Response(envelope, {
      status: 402,
      headers: { "content-type": "application/json" },
    });
    const error = errorFromResponse(response, envelope);
    expect(error.status).toBe(402);
    expect(error.code).toBe("KEY_BUDGET_EXHAUSTED");
    expect(error.message).toBe("Budget exhausted");
    expect(friendlyError(error)).toContain("budget");

    const forbidden = errorFromResponse(new Response("nope", { status: 403 }), "nope");
    expect(forbidden.status).toBe(403);
    expect(friendlyError(forbidden)).toContain("not allowed");

    const tooBig = errorFromResponse(new Response("", { status: 413 }), "");
    expect(friendlyError(tooBig)).toContain("50 MB");

    const unauth = errorFromResponse(new Response("", { status: 401 }), "");
    expect(friendlyError(unauth)).toContain("expired");
  });
});

describe("JSON-RPC and Exa MCP parsing", () => {
  it("reads JSON-RPC answers from JSON and from SSE streams", () => {
    const json = readJsonRpc("application/json", '{"jsonrpc":"2.0","id":2,"result":{"ok":true}}', 2);
    expect(json.result).toEqual({ ok: true });

    const sse = [
      'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"early":true}}',
      'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"content":[]}}',
      "",
    ].join("\n\n");
    const fromSse = readJsonRpc("text/event-stream; charset=utf-8", sse, 2);
    expect(fromSse.result).toEqual({ content: [] });

    const errorSse = 'data: {"jsonrpc":"2.0","id":2,"error":{"message":"bad tool"}}\n\n';
    expect(readJsonRpc("text/event-stream", errorSse, 2).error?.message).toBe("bad tool");

    expect(() => readJsonRpc("application/json", "not json", 2)).toThrowError(
      /unreadable response/,
    );
  });

  it("parses Exa text blocks into clean, deduplicated http(s) sources", () => {
    const text = [
      "Title: Eiffel Tower - Wikipedia",
      "URL: https://en.wikipedia.org/wiki/Eiffel_Tower",
      "Published: 2026-01-02T00:00:00.000Z",
      "Author: Wikipedia",
      "Highlights:",
      "The tower is 330 metres tall.",
      "It is in Paris.",
      "",
      "---",
      "",
      "URL: javascript:alert(1)",
      "Highlights:",
      "bad link",
      "",
      "---",
      "",
      "Title:   Duplicate   page  ",
      "URL: https://en.wikipedia.org/wiki/Eiffel_Tower",
      "Highlights:",
      "duplicate",
      "",
      "---",
      "",
      "URL: https://example.org/no-title",
      "Highlights:",
      "Line one",
      "Line two",
      "",
      "---",
      "",
      "Title: No link here",
      "Author: Someone",
      "Highlights:",
      "ignored",
    ].join("\n");

    const results = parseExaResults(text);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      id: 1,
      title: "Eiffel Tower - Wikipedia",
      url: "https://en.wikipedia.org/wiki/Eiffel_Tower",
      domain: "en.wikipedia.org",
      snippet: "The tower is 330 metres tall. It is in Paris.",
      published: "2026-01-02T00:00:00.000Z",
    });
    expect(results[1]).toEqual({
      id: 2,
      title: "example.org",
      url: "https://example.org/no-title",
      domain: "example.org",
      snippet: "Line one Line two",
    });
    expect(parseExaResults("No search results found.")).toEqual([]);
    expect(parseExaResults("")).toEqual([]);
  });

  it("skips every non-http(s) scheme", () => {
    const text = [
      "Title: Bad",
      "URL: ftp://example.org/file",
      "Highlights:",
      "x",
      "",
      "---",
      "",
      "Title: Relative",
      "URL: /wiki/Eiffel_Tower",
      "Highlights:",
      "x",
      "",
      "---",
      "",
      "Title: Good",
      "URL: http://example.org/ok",
      "Highlights:",
      "fine",
    ].join("\n");
    const results = parseExaResults(text);
    expect(results.map((r) => r.url)).toEqual(["http://example.org/ok"]);
  });

  it("runs the MCP handshake and reads cost from the response header", async () => {
    const seen: { url: string; headers: Record<string, string>; body: string; method: string }[] = [];
    let step = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      step += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({
        url: urlOf(input),
        headers,
        body: String(init?.body ?? ""),
        method: init?.method ?? "GET",
      });
      if (step === 1) {
        return jsonResponse(
          { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
          200,
          { "mcp-session-id": "sess-42" },
        );
      }
      if (step === 2) return new Response(null, { status: 202 });
      return sseResponse(
        2,
        [
          "Title: Eiffel Tower - Wikipedia",
          "URL: https://en.wikipedia.org/wiki/Eiffel_Tower",
          "Highlights:",
          "330 metres.",
          "",
          "---",
          "",
          "Title: Second",
          "URL: https://example.org/second",
          "Highlights:",
          "More.",
          "",
          "---",
          "",
          "Title: Third",
          "URL: https://example.org/third",
          "Highlights:",
          "Extra.",
        ].join("\n"),
      );
    };

    const result = await searchWeb({
      apiKey: "sk_test_key",
      query: "  The   Eiffel Tower is 330 metres tall?  ",
      numResults: 2,
      fetchImpl,
    });

    expect(step).toBe(3);
    expect(seen.every((req) => req.url === "https://gen.pollinations.ai/mcp/exa")).toBe(true);
    expect(seen.every((req) => req.headers.Authorization === "Bearer sk_test_key")).toBe(true);
    expect(seen[0].headers["Mcp-Session-Id"]).toBeUndefined();
    expect(seen[1].headers["Mcp-Session-Id"]).toBe("sess-42");
    expect(seen[2].headers["Mcp-Session-Id"]).toBe("sess-42");

    const initBody = JSON.parse(seen[0].body) as { method: string; params: { clientInfo: { name: string } } };
    expect(initBody.method).toBe("initialize");
    expect(initBody.params.clientInfo.name).toBe("factline");
    expect(JSON.parse(seen[1].body)).toEqual({ jsonrpc: "2.0", method: "notifications/initialized" });
    const callBody = JSON.parse(seen[2].body) as {
      method: string;
      params: { name: string; arguments: { query: string; numResults: number } };
    };
    expect(callBody.method).toBe("tools/call");
    expect(callBody.params.name).toBe("web_search_exa");
    expect(callBody.params.arguments).toEqual({
      query: "The Eiffel Tower is 330 metres tall?",
      numResults: 2,
    });

    expect(result.cost).toBe(0.007);
    expect(result.results).toHaveLength(2);
    expect(result.results.map((r) => r.url)).toEqual([
      "https://en.wikipedia.org/wiki/Eiffel_Tower",
      "https://example.org/second",
    ]);
  });

  it("clamps numResults and falls back to the catalog search price without a cost header", async () => {
    let step = 0;
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      step += 1;
      bodies.push(String(init?.body ?? ""));
      if (step === 1) {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: {} });
      }
      if (step === 2) return new Response(null, { status: 202 });
      return sseResponse(2, EXA_TEXT, null);
    };
    const result = await searchWeb({
      apiKey: "sk",
      query: "eiffel tower height",
      numResults: 99,
      fetchImpl,
    });
    const callBody = JSON.parse(bodies[2]) as {
      params: { arguments: { numResults: number } };
    };
    expect(callBody.params.arguments.numResults).toBe(10);
    expect(result.cost).toBe(PRICES.exaSearch);
    expect(result.results[0].url).toBe("https://en.wikipedia.org/wiki/Eiffel_Tower");
  });

  it("surfaces tool errors and retries a rate-limited initialize", async () => {
    let calls = 0;
    const toolErrorFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ jsonrpc: "2.0", id: 1, result: {} });
      if (calls === 2) return new Response(null, { status: 202 });
      return jsonResponse({ jsonrpc: "2.0", id: 2, error: { message: "search backend down" } });
    };
    await expect(
      searchWeb({ apiKey: "sk", query: "q", fetchImpl: toolErrorFetch, retries: 0 }),
    ).rejects.toMatchObject({ status: 502, code: "MCP_TOOL_ERROR" });

    const sleeps: number[] = [];
    let step = 0;
    const retryFetch: typeof fetch = async () => {
      step += 1;
      if (step === 1) {
        return errorEnvelope(429, "RATE_LIMIT_EXCEEDED", "Slow down", { "retry-after": "0" });
      }
      if (step === 2) return jsonResponse({ jsonrpc: "2.0", id: 1, result: {} });
      if (step === 3) return new Response(null, { status: 202 });
      return sseResponse(2, EXA_TEXT);
    };
    const result = await searchWeb({
      apiKey: "sk",
      query: "q",
      fetchImpl: retryFetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(step).toBe(4);
    expect(sleeps).toEqual([250]);
    expect(result.results).toHaveLength(1);
  });
});

describe("account balance", () => {
  it("reads quest and paid balance from /account/balance", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push({ url: urlOf(input), headers: (init?.headers ?? {}) as Record<string, string> });
      return jsonResponse({ balance: 4.72, accountBalance: { tier: 3.5, paid: 1.22 } });
    };
    const balance = await getBalance("sk_test_key", { fetchImpl });
    expect(seen[0].url).toBe("https://gen.pollinations.ai/account/balance");
    expect(seen[0].headers.Authorization).toBe("Bearer sk_test_key");
    expect(balance).toEqual({ known: true, total: 4.72, quest: 3.5, paid: 1.22 });
  });

  it("degrades quietly when the balance endpoint fails", async () => {
    const fetchImpl: typeof fetch = async () => new Response("nope", { status: 500 });
    const balance = await getBalance("sk", { fetchImpl });
    expect(balance).toEqual({ known: false, total: 0, quest: null, paid: null });
  });
});
