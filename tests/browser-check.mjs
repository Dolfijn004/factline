// End-to-end browser check for Factline.
// Runs against a local preview server or the live site. All gen.pollinations.ai
// requests are intercepted and answered with mocks, so no Pollinations balance
// or real sign-in is used. External assets (polli-connect widget, badge) load
// from their real CDNs.
//
// Usage: BASE_URL=http://localhost:4173/ SCREENSHOT_PATH=public/screenshot.png node tests/browser-check.mjs

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:4173/";
const SCREENSHOT_PATH = process.env.SCREENSHOT_PATH ?? "";
const AUTH = "sk_test_mock";
const WIKI_EIFFEL = "https://en.wikipedia.org/wiki/Eiffel_Tower";

const MOCK_CLAIMS = [
  {
    claim: "The Eiffel Tower is 330 metres tall.",
    quote: "The Eiffel Tower is 330 metres tall.",
    timestamp: "00:10",
  },
  {
    claim: "The Great Wall of China is visible from the Moon.",
    quote: "the Great Wall of China is visible from the Moon",
    timestamp: null,
  },
  {
    claim: "Coffee is the best drink in the world.",
    quote: "Coffee is the best drink in the world.",
    timestamp: null,
  },
];

const PASTE = [
  "[00:10] HOST: The Eiffel Tower is 330 metres tall.",
  "[00:20] HOST: The Great Wall of China is visible from the Moon.",
  "[00:30] GUEST: Coffee is the best drink in the world.",
].join("\n");

const failures = [];
let checks = 0;
function check(condition, message) {
  checks += 1;
  if (condition) {
    console.log(`  ok   ${message}`);
  } else {
    failures.push(message);
    console.error(`  FAIL ${message}`);
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const stats = {
  balance: 0,
  chat: [],
  exa: [],
  exaToolQueries: [],
  stt: [],
  authHeaders: [],
};
let forceInsufficient = false;

function jsonFulfill(route, cors, status, body) {
  return route.fulfill({
    status,
    headers: { ...cors, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function handleGen(route) {
  const request = route.request();
  const url = new URL(request.url());
  const headers = request.headers();
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers":
      headers["access-control-request-headers"] ?? "authorization, content-type, accept, mcp-session-id",
    "access-control-expose-headers": "x-pollinations-mcp-cost, mcp-session-id",
  };
  if (request.method() === "OPTIONS") {
    return route.fulfill({ status: 204, headers: cors });
  }
  if (headers.authorization) stats.authHeaders.push(headers.authorization);
  await delay(110);
  const pathname = url.pathname;

  if (pathname === "/account/balance") {
    stats.balance += 1;
    return jsonFulfill(route, cors, 200, {
      balance: 4.72,
      accountBalance: { tier: 3.5, paid: 1.22 },
    });
  }

  if (pathname === "/v1/audio/transcriptions") {
    const raw = request.postData() ?? "";
    stats.stt.push({
      hasModel: raw.includes('name="model"') && raw.includes("microsoft/mai-transcribe-2.5"),
      hasFormat: raw.includes('name="response_format"') && raw.includes("verbose_json"),
    });
    return jsonFulfill(route, cors, 200, {
      text: "The Eiffel Tower is 330 metres tall. It was completed in 1889.",
      language: "en",
      duration: 8,
      segments: [
        { id: 0, start: 0, end: 4, text: "The Eiffel Tower is 330 metres tall." },
        { id: 1, start: 4.2, end: 8, text: "It was completed in 1889." },
      ],
      usage: { type: "duration", seconds: 8 },
    });
  }

  if (pathname === "/v1/chat/completions") {
    const body = JSON.parse(request.postData() ?? "{}");
    const system = body.messages?.find((m) => m.role === "system")?.content ?? "";
    const user = body.messages?.find((m) => m.role === "user")?.content ?? "";
    stats.chat.push({ system, user, body });
    if (forceInsufficient && system.includes("claim desk")) {
      forceInsufficient = false;
      return jsonFulfill(route, cors, 402, {
        status: 402,
        success: false,
        error: { code: "INSUFFICIENT_BALANCE", message: "Insufficient balance." },
      });
    }
    if (system.includes("claim desk")) {
      return jsonFulfill(route, cors, 200, {
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: JSON.stringify({ claims: MOCK_CLAIMS }) },
          },
        ],
        usage: { prompt_tokens: 1200, completion_tokens: 150 },
      });
    }
    let verdict;
    if (user.includes("Eiffel Tower")) {
      verdict = {
        verdict: "supported",
        explanation: "The cited page gives the tower's height as 330 metres.",
        source_ids: [1],
      };
    } else if (user.includes("Coffee")) {
      verdict = {
        verdict: "not_checkable",
        explanation: "This is a matter of taste, not a factual claim.",
        source_ids: [],
      };
    } else {
      verdict = { verdict: "unclear", explanation: "No answer.", source_ids: [] };
    }
    return jsonFulfill(route, cors, 200, {
      choices: [
        {
          finish_reason: "stop",
          message: { role: "assistant", content: JSON.stringify(verdict) },
        },
      ],
      usage: { prompt_tokens: 900, completion_tokens: 80 },
    });
  }

  if (pathname === "/mcp/exa") {
    const rpc = JSON.parse(request.postData() ?? "{}");
    const method = rpc.method;
    stats.exa.push({ method });
    if (method === "initialize") {
      return route.fulfill({
        status: 200,
        headers: { ...cors, "content-type": "application/json", "mcp-session-id": "sess-test" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { protocolVersion: "2025-06-18", capabilities: {} },
        }),
      });
    }
    if (method === "notifications/initialized") {
      return route.fulfill({ status: 202, headers: cors, body: "" });
    }
    if (method === "tools/call") {
      const query = rpc.params?.arguments?.query ?? "";
      stats.exaToolQueries.push(query);
      let text;
      if (query.includes("Eiffel")) {
        text = [
          [
            "Title: Eiffel Tower - Wikipedia",
            `URL: ${WIKI_EIFFEL}`,
            "Published: 2026-01-02",
            "Highlights:",
            "The tower is 330 metres (1,083 ft) tall, about the same height as an 81-storey building.",
          ].join("\n"),
          [
            "Title: Eiffel Tower key figures",
            "URL: https://www.toureiffel.paris/en/the-monument/key-figures",
            "Highlights:",
            "The Eiffel Tower is 330 metres tall.",
          ].join("\n"),
        ].join("\n\n---\n\n");
      } else if (query.includes("Coffee")) {
        text = [
          "Title: Coffee - Wikipedia",
          "URL: https://en.wikipedia.org/wiki/Coffee",
          "Highlights:",
          "Coffee is a beverage brewed from roasted coffee beans.",
        ].join("\n");
      } else {
        text = "No search results found.";
      }
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text }] },
      });
      return route.fulfill({
        status: 200,
        headers: {
          ...cors,
          "content-type": "text/event-stream",
          "x-pollinations-mcp-cost": "0.007",
        },
        body: `event: message\ndata: ${payload}\n\n`,
      });
    }
    return jsonFulfill(route, cors, 200, {
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      error: { message: `Unexpected method ${method}` },
    });
  }

  return route.fulfill({ status: 404, headers: cors, body: "not mocked" });
}

async function waitText(page, selector, includes, timeout = 10000) {
  await page.waitForFunction(
    ({ sel, text }) => {
      const node = document.querySelector(sel);
      return !!node && (node.textContent ?? "").includes(text);
    },
    { sel: selector, text: includes },
    { timeout },
  );
}

async function fullText(page, selector) {
  return (await page.locator(selector).first().textContent()) ?? "";
}

function makeWav() {
  const sampleRate = 8000;
  const samples = sampleRate; // one second
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000);
    buffer.writeInt16LE(value, 44 + i * 2);
  }
  return buffer;
}

const browser = await chromium.launch();
let exitCode = 0;

try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(BASE_URL).origin,
  });
  await context.route("https://gen.pollinations.ai/**", handleGen);

  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });

  console.log(`Factline browser check against ${BASE_URL}`);

  // -------------------------------------------------------------------------
  // 1. Load, widget, badge, example demo
  // -------------------------------------------------------------------------
  await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#ledger .claim-card", { timeout: 20000 });
  check((await page.title()).includes("Factline"), "page title names Factline");

  const widgetLoaded = await page
    .waitForFunction(() => !!customElements.get("polli-connect"), null, { timeout: 15000 })
    .then(() => true)
    .catch(() => false);
  check(widgetLoaded, "polli-connect script loads and registers the sign-in widget");
  if (widgetLoaded) {
    const widgetReady = await page
      .waitForSelector("polli-connect button", { timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    check(widgetReady, "polli-connect renders its button without an app key");
  }

  const badgeLoaded = await page
    .waitForFunction(
      () => {
        const img = document.querySelector('img[alt="Made with pollinations.ai"]');
        return !!img && img.complete && img.naturalWidth > 0;
      },
      null,
      { timeout: 15000 },
    )
    .then(() => true)
    .catch(() => false);
  check(badgeLoaded, "Made with pollinations.ai badge image loads");
  const badge = await page.evaluate(() => {
    const img = document.querySelector('img[alt="Made with pollinations.ai"]');
    return { href: img?.closest("a")?.getAttribute("href") ?? "" };
  });
  check(badge.href === "https://pollinations.ai/?ref=badge", "badge links to pollinations.ai");

  const demoBanner = await fullText(page, "#board-banner");
  check(
    demoBanner.includes("Canned sample result") && demoBanner.includes("Example demo"),
    "example banner says the result is a canned sample",
  );
  check((await fullText(page, "#ledger")).includes("5 claims checked"), "demo ledger shows five claims");
  check(
    (await fullText(page, ".claim-card .verdict-stamp")).includes("Supported"),
    "demo claim 1 is stamped Supported",
  );
  check(
    (await fullText(page, ".claim-card .claim-text")).includes("Eiffel Tower is about 330 metres"),
    "demo claim 1 is the Eiffel Tower height claim",
  );
  check(
    (await fullText(page, ".claim-card .timestamp-value")) === "00:06",
    "demo claim 1 shows its timestamp",
  );
  const demoLink = page.locator(".claim-card .source-link").first();
  check((await demoLink.getAttribute("href")) === WIKI_EIFFEL, "demo source opens the real Eiffel Tower page");
  check(
    (await demoLink.getAttribute("target")) === "_blank" &&
      ((await demoLink.getAttribute("rel")) ?? "").includes("noopener"),
    "source links open in a new tab with noopener",
  );

  await page.locator('[data-nav="next"]').click();
  await waitText(page, "#nav-position", "Claim 2 of 5");
  await waitText(page, ".claim-card .verdict-stamp", "Contradicted");
  check(
    (await fullText(page, ".claim-card .claim-text")).includes("Great Wall of China"),
    "next arrow moves to the Great Wall claim",
  );
  check((await page.locator(".claim-tab").count()) === 5, "claim list shows all five claims");

  await page.locator(".claim-tab").nth(4).click();
  await waitText(page, ".claim-card .verdict-stamp", "Not checkable");
  check((await page.locator(".claim-card .source-link").count()) === 0, "not_checkable demo claim lists no sources");
  await page.locator(".claim-tab").nth(3).click();
  await waitText(page, ".claim-card .verdict-stamp", "Unclear");
  check(
    (await page.locator(".claim-card .source-link").first().getAttribute("href")) ===
      "https://en.wikipedia.org/wiki/Health_effects_of_coffee",
    "unclear demo claim still shows its real reference",
  );
  await page.locator(".claim-tab").nth(0).click();
  await waitText(page, ".claim-card .claim-text", "Eiffel Tower");
  await page.locator("#copy-claim").click();
  await waitText(page, "#copy-feedback", "copied");
  let clip = await page.evaluate(() => navigator.clipboard.readText());
  check(
    clip.includes("EXAMPLE DEMO") &&
      clip.includes("Verdict: Supported") &&
      clip.includes(WIKI_EIFFEL),
    "copying a demo claim includes the demo label, verdict and real source URL",
  );

  // -------------------------------------------------------------------------
  // 2. Signed-out gate
  // -------------------------------------------------------------------------
  await page.locator("#tab-paste").click();
  check(
    (await page.locator("#panel-paste").isVisible()) && !(await page.locator("#panel-upload").isVisible()),
    "paste transcript tab switches panels",
  );
  await page.fill("#transcript-input", PASTE);
  await page.locator("#run-button").click();
  await waitText(page, "#run-error", "Sign in with Pollinations");
  check(await page.locator("#run-error").isVisible(), "signed-out check asks the user to sign in");
  check(
    stats.chat.length === 0 && stats.exa.length === 0 && stats.stt.length === 0,
    "signed-out check sends no API requests",
  );
  check(
    (await fullText(page, "#estimate-line")).includes("Estimated max cost: $0.05"),
    "cost estimate is shown before running a pasted transcript",
  );

  // -------------------------------------------------------------------------
  // 3. Simulated sign-in through the polli-connect element
  // -------------------------------------------------------------------------
  const signedIn = await page.evaluate(() => {
    const el = document.querySelector("polli-connect");
    if (!el) return false;
    el.apiKey = "sk_test_mock";
    el.dispatchEvent(new Event("change"));
    return true;
  });
  check(signedIn, "polli-connect element exposes apiKey for sign-in sync");
  await waitText(page, "#account-line", "Quest $3.50");
  const account = await fullText(page, "#account-line");
  check(account.includes("Signed in with Pollinations") && account.includes("Paid $1.22"), "account line shows quest and paid balance");
  check(stats.balance >= 1, "balance endpoint is called after sign-in");
  check(stats.authHeaders.includes(`Bearer ${AUTH}`), "balance call uses the connect key as a bearer token");

  // -------------------------------------------------------------------------
  // 4. Live check with a pasted transcript (mocked Pollinations backend)
  // -------------------------------------------------------------------------
  await page.locator("#run-button").click();
  const progressShown = await page
    .waitForSelector("#progress-panel:not([hidden])", { timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  check(progressShown, "progress panel appears while the check is running");
  if (progressShown) {
    const progressText = await fullText(page, "#progress-panel");
    check(
      progressText.includes("Est. spend") && /\d+ calls?/.test(progressText),
      "progress panel shows estimated spend and call count",
    );
    check((await page.locator("#progress-steps .step").count()) >= 2, "progress panel lists pipeline steps");
  }

  await page.waitForSelector(".board-banner--live", { timeout: 20000 });
  await waitText(page, "#ledger .ledger-heading", "3 claims checked");
  check((await page.locator("#run-error").isHidden()), "sign-in error clears after a successful run");
  const liveBanner = await fullText(page, "#board-banner");
  check(
    liveBanner.includes("Live check") && !liveBanner.includes("Canned sample"),
    "live banner replaces the demo banner",
  );
  check(!(await fullText(page, "#ledger")).includes("Canned sample"), "live ledger is not labelled as canned");
  const meta = await fullText(page, ".run-meta");
  check(
    meta.includes("Pasted transcript") && meta.includes("6 API calls") && meta.includes("$0.02 est."),
    "result meta shows the source, six API calls and estimated cost",
  );
  const tallyTexts = await page.locator(".tally-chip").allTextContents();
  check(
    tallyTexts.length === 3 &&
      tallyTexts.some((t) => t.includes("1 Supported")) &&
      tallyTexts.some((t) => t.includes("1 Unclear")) &&
      tallyTexts.some((t) => t.includes("1 Not checkable")),
    "tally summarises the three verdicts",
  );

  await waitText(page, ".claim-card .verdict-stamp", "Supported");
  check(
    (await fullText(page, ".claim-card .claim-text")) === "The Eiffel Tower is 330 metres tall.",
    "claim 1 renders the extracted claim",
  );
  check((await fullText(page, ".claim-card .timestamp-value")) === "00:10", "claim 1 keeps the extractor timestamp");
  check(
    (await fullText(page, ".claim-card .claim-quote")).includes("The Eiffel Tower is 330 metres tall."),
    "claim 1 shows the quote from the clip",
  );
  check(
    (await fullText(page, ".claim-card .claim-explanation")).includes("330 metres"),
    "claim 1 shows the model's explanation",
  );
  check((await page.locator(".claim-card .source-link").count()) === 1, "only the cited search result is shown as a source");
  check(
    (await page.locator(".claim-card .source-link").first().getAttribute("href")) === WIKI_EIFFEL,
    "the cited source keeps the real URL from the search result",
  );
  check(
    (await fullText(page, ".claim-card .source-title")).includes("Eiffel Tower - Wikipedia"),
    "source title comes from the search result",
  );

  check(stats.chat.length === 3, "one extraction call and two verdict calls were made");
  check(
    stats.exa.filter((entry) => entry.method === "tools/call").length === 3,
    "each of the three claims triggered exactly one Exa search",
  );
  check(stats.stt.length === 0, "pasted transcript path makes no transcription call");
  check(
    stats.chat[0].body.model === "openai/gpt-5.4-nano" &&
      stats.chat[0].body.response_format?.type === "json_object",
    "claim extraction uses the standard JSON-mode text model",
  );
  check(
    stats.chat[0].system.includes("claim desk") &&
      stats.chat[0].user.includes("[00:20] HOST: The Great Wall"),
    "pasted transcript is sent as the extraction input",
  );
  const eiffelVerdict = stats.chat.find((entry) => entry.user.includes(WIKI_EIFFEL));
  check(
    !!eiffelVerdict && eiffelVerdict.user.includes("[1] Eiffel Tower - Wikipedia"),
    "verdict prompt contains numbered results from the search",
  );
  check(
    stats.authHeaders.length > 0 && stats.authHeaders.every((value) => value === `Bearer ${AUTH}`),
    "every mocked Pollinations request carries the bearer token",
  );

  await page.locator(".claim-tab").nth(1).click();
  await waitText(page, ".claim-card .verdict-stamp", "Unclear");
  check((await fullText(page, ".claim-card .claim-text")).includes("Great Wall"), "claim 2 is the Great Wall claim");
  check(
    (await fullText(page, ".claim-card .no-sources")).includes("No usable sources were found"),
    "claim with no search results stays unclear and says why",
  );
  check((await page.locator(".claim-card .source-link").count()) === 0, "claim without search results shows no source links");
  check(
    (await fullText(page, ".claim-card .timestamp-value")) === "00:20",
    "missing extractor timestamp falls back to the transcript line",
  );

  await page.locator(".claim-tab").nth(2).click();
  await waitText(page, ".claim-card .verdict-stamp", "Not checkable");
  check((await page.locator(".claim-card .source-link").count()) === 0, "not_checkable claim drops any sources");
  check(
    (await fullText(page, ".claim-card .no-sources")).includes("Not a verifiable factual claim"),
    "not_checkable explains that no sources apply",
  );
  check((await fullText(page, ".claim-card .timestamp-value")) === "00:30", "timestamp is resolved for claim 3");

  await page.locator(".claim-tab").nth(0).click();
  await waitText(page, ".claim-card .claim-text", "Eiffel Tower");
  await page.locator("#copy-claim").click();
  await waitText(page, "#copy-feedback", "copied");
  clip = await page.evaluate(() => navigator.clipboard.readText());
  check(
    clip.includes("Claim: The Eiffel Tower is 330 metres tall.") &&
      clip.includes("Verdict: Supported") &&
      clip.includes(`- Eiffel Tower - Wikipedia — ${WIKI_EIFFEL}`) &&
      !clip.includes("EXAMPLE DEMO"),
    "copying a live claim yields claim, verdict and source URL without the demo label",
  );

  await page.locator(".usage-details summary").click();
  const usageText = await fullText(page, ".usage-details");
  check(
    usageText.includes("Usage & cost estimate · $0.02") &&
      usageText.includes("Claim finding") &&
      usageText.includes("3 Exa searches") &&
      usageText.includes("Verdicts"),
    "usage breakdown shows tokens, three searches and the estimated cost",
  );
  check(!usageText.includes("Transcription"), "pasted transcript usage lists no transcription line");
  await page.locator(".transcript-details summary").click();
  check(
    (await fullText(page, ".transcript-details .transcript-text")).includes("Coffee is the best drink"),
    "transcript used is available for review",
  );

  // -------------------------------------------------------------------------
  // 5. Audio upload: transcription path
  // -------------------------------------------------------------------------
  await page.locator("#tab-upload").click();
  check(await page.locator("#dropzone").isVisible(), "upload tab shows the drop zone");
  await page.setInputFiles("#media-input", {
    name: "clip.wav",
    mimeType: "audio/wav",
    buffer: makeWav(),
  });
  await page.waitForSelector("#file-chip:not([hidden])", { timeout: 10000 });
  const chip = await fullText(page, "#file-chip");
  check(chip.includes("AUDIO") && chip.includes("clip.wav"), "chosen audio file is listed with its kind and name");
  check(
    /Estimated max cost: \$0\.0[567]/.test(await fullText(page, "#estimate-line")),
    "cost estimate appears for the chosen clip",
  );

  const sttBefore = stats.stt.length;
  const chatBefore = stats.chat.length;
  await page.locator("#run-button").click();
  await waitText(page, "#ledger .run-meta", "Audio: clip.wav", 20000);
  await page.waitForSelector("#progress-panel", { state: "hidden", timeout: 5000 });
  check(stats.stt.length === sttBefore + 1, "audio upload triggered exactly one transcription call");
  const sttCall = stats.stt[stats.stt.length - 1];
  check(
    sttCall.hasModel && sttCall.hasFormat,
    "transcription request uses the standard speech-to-text model with verbose_json",
  );
  const audioMeta = await fullText(page, ".run-meta");
  check(
    audioMeta.includes("Audio: clip.wav") &&
      audioMeta.includes("7 API calls") &&
      audioMeta.includes("$0.02 est."),
    "audio result meta counts transcription, extraction, three searches and two verdicts",
  );
  check(
    (await page.locator(".transcript-text").first().textContent()).includes("The Eiffel Tower is 330 metres tall."),
    "transcribed text is shown in the result",
  );
  await waitText(page, ".claim-card .verdict-stamp", "Supported");
  check(
    stats.chat.length === chatBefore + 3 && stats.exa.filter((e) => e.method === "tools/call").length === 6,
    "transcribed claims went through extraction, search and verdicts",
  );

  // -------------------------------------------------------------------------
  // 6. Input limits and API error handling in the UI
  // -------------------------------------------------------------------------
  await page.locator("#tab-paste").click();
  await page.fill("#transcript-input", "x".repeat(14001));
  await waitText(page, "#transcript-count", "14,001 / 14,000");
  check(
    await page.locator("#transcript-count").evaluate((el) => el.classList.contains("is-over")),
    "over-limit transcript is flagged in the counter",
  );
  check(
    (await fullText(page, "#transcript-note")).includes("Too long by 1 character"),
    "counter note says how far over the limit the transcript is",
  );
  const chatBeforeLimit = stats.chat.length;
  await page.locator("#run-button").click();
  await waitText(page, "#run-error", "limit is 14,000");
  check((await fullText(page, "#run-error")).includes("14,001 characters"), "over-limit transcript is blocked with a clear message");
  check(stats.chat.length === chatBeforeLimit, "over-limit transcript sends no API request");

  await page.fill("#transcript-input", PASTE);
  forceInsufficient = true;
  await page.locator("#run-button").click();
  await page.waitForSelector(".board-banner--error", { timeout: 15000 });
  await waitText(page, "#run-error", "balance cannot cover");
  check(true, "a 402 insufficient-balance answer stops the check with a plain explanation");
  check(forceInsufficient === false, "the mocked 402 was returned by the extraction call");
  check(
    (await fullText(page, "#ledger")).includes("We could not finish this check"),
    "failed check replaces the ledger with an explanation",
  );
  check(await page.locator("#progress-panel").isHidden(), "progress panel hides after an error");

  // -------------------------------------------------------------------------
  // 7. Mobile layout
  // -------------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#ledger .claim-card", { timeout: 15000 });
  const widths = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
    inner: window.innerWidth,
  }));
  check(
    widths.doc <= 391 && widths.body <= 391,
    `390px mobile layout has no horizontal overflow (page ${widths.doc}px, viewport ${widths.inner}px)`,
  );
  check((await page.locator("#board-banner").textContent()).includes("Canned sample result"), "fresh load starts on the example demo again");
  await page.locator("#tab-paste").click();
  check(await page.locator("#transcript-input").isVisible(), "paste tab works on mobile");

  // -------------------------------------------------------------------------
  // 8. Console health
  // -------------------------------------------------------------------------
  const unexpectedConsole = consoleErrors.filter((text) => !/status of 402/.test(text));
  check(pageErrors.length === 0, `no uncaught page errors${pageErrors.length ? `: ${pageErrors.join(" | ")}` : ""}`);
  check(
    unexpectedConsole.length === 0,
    `no unexpected console errors${unexpectedConsole.length ? `: ${unexpectedConsole.join(" | ")}` : ""}`,
  );

  // -------------------------------------------------------------------------
  // 9. Optional 16:9 screenshot of the fresh default page
  // -------------------------------------------------------------------------
  if (SCREENSHOT_PATH) {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#ledger .claim-card", { timeout: 15000 });
    await page
      .waitForFunction(
        () => {
          const img = document.querySelector('img[alt="Made with pollinations.ai"]');
          return !!img && img.complete && img.naturalWidth > 0;
        },
        null,
        { timeout: 15000 },
      )
      .catch(() => {});
    await page.waitForSelector("polli-connect button", { timeout: 10000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready);
    await delay(400);
    await mkdir(path.dirname(SCREENSHOT_PATH), { recursive: true });
    await page.screenshot({ path: SCREENSHOT_PATH });
    console.log(`  screenshot saved to ${SCREENSHOT_PATH}`);
  }
} catch (error) {
  console.error("Browser check crashed:", error);
  failures.push(`crashed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await browser.close();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} of ${checks} browser checks failed:`);
  for (const failure of failures) console.error(` - ${failure}`);
  exitCode = 1;
} else {
  console.log(`\nAll ${checks} browser checks passed.`);
}
process.exit(exitCode);
