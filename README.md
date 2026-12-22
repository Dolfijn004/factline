# Factline

[![Made with pollinations.ai](https://raw.githubusercontent.com/pollinations/pollinations/main/packages/ui/src/brand/badge-made-with.svg)](https://pollinations.ai/?ref=badge)

**Check the claims in a video or podcast.** Factline turns a clip or transcript into a
verification ledger: it finds the checkable claims, searches the live web through
Pollinations, and stamps every claim with a verdict and the real sources behind it.

**Live app:** <https://dolfijn004.github.io/factline/>

![Factline verification desk showing the labelled example demo](docs/screenshot.png)

## What it does

- **Upload audio or video, or paste a transcript.** Audio in a supported format goes to
  Pollinations speech-to-text directly. Video is decoded in your browser first, so only a
  small 16 kHz mono WAV of the audio track is sent. A pasted transcript skips
  transcription entirely.
- **Finds up to six checkable claims** with a standard Pollinations text model. Timestamps
  from transcription segments or `[mm:ss]` transcript markers are kept, and a missing
  timestamp is looked up from the quote in the transcript.
- **Checks each claim against live search results.** If nothing useful is found, the
  verdict is `unclear` and no source is shown.
- **Shows a verdict with proof:** `supported`, `contradicted`, `unclear` or
  `not_checkable`. Each claim also gets a short explanation, a quote from the clip, the
  cited sources as clickable links (opening in a new tab) and a **Copy claim + verdict**
  button.
- **Keeps you in control of cost.** The desk shows a worst-case estimate before you run,
  the board shows progress and estimated spend while it runs, and the result has a
  per-service usage breakdown.
- **Signs in with Pollinations.** Users sign in through `polli-connect` and pay from their
  own Pollinations balance. Factline asks for a $5 budget for 7 days and the `profile`
  and `usage` scopes. No API key is baked into the app or the repo.

### Example demo

The app opens on a canned example so a reviewer can see every verdict immediately. It is
labelled **EXAMPLE DEMO** on the board, in the copy text and in the usage details: no
models are called and no credit is used. Its five claims use real Wikipedia reference URLs.
Press **See example result** at any time to return to it.

## How a check runs

| Step | What happens | Pollinations calls |
| --- | --- | --- |
| 1. Transcribe | Audio goes to `microsoft/mai-transcribe-2.5` with `response_format=verbose_json`. Video and other audio formats are decoded locally with Web Audio into 16 kHz mono WAV first. Pasted transcripts skip this step. | 0–1 |
| 2. Find claims | `openai/gpt-5.4-nano` (JSON mode, low reasoning effort) picks up to six checkable claims and quotes, with timestamps. | 1 |
| 3. Search | For each claim, the app calls `web_search_exa` on Pollinations' hosted Exa Search MCP (`/mcp/exa`) with up to 5 results. | 1 per claim |
| 4. Judge | `openai/gpt-5.4-nano` reads the numbered search results and returns a verdict, explanation and cited result numbers. | 1 per claim with results |

A three-claim pasted transcript where every claim finds sources makes 7 API calls (one
extraction, three searches, three verdicts) and costs about **$0.03**; the three searches
alone are $0.021. When a claim's search returns nothing usable, its verdict call is
skipped, so it makes 6 calls and costs a little less. A 12-minute audio clip has a
worst-case estimate of about **$0.07**.

### Verdict safety rules

These rules are enforced in code (`src/pipeline.ts`), not only requested in prompts:

- Sources are **always** objects parsed from real search results. The verdict model can
  only cite result numbers; it can never contribute a URL or a citation of its own.
- `supported` and `contradicted` require at least one valid cited source. Otherwise the
  verdict is downgraded to `unclear` with the reviewed search results attached.
- If search returns nothing usable, the verdict is `unclear` with no sources and the
  verdict model is not called.
- `not_checkable` never shows sources.
- Only `http:` and `https:` URLs are allowed as links. All ledger content is built with
  DOM `textContent`, never with HTML strings.
- A failure on one claim (for example a search outage or a failed verdict call) becomes
  `unclear` for that claim. Authentication, balance and permission errors (`401`, `402`,
  `403`, and `400` on the verdict call) stop the whole run. `429` and transient `5xx`
  responses are retried once, honoring `Retry-After` for rate limits.

## Models, prices and Quest credit

Prices and model metadata were checked in the live Pollinations catalog on **22 December
2026**. The live catalog is always the source of truth.

| Job | Service | Catalog price | Default path |
| --- | --- | --- | --- |
| Speech to text | `microsoft/mai-transcribe-2.5` | $0.10 per audio hour ($0.000027777778/s) | Standard model, `paid_only: false` |
| Claim finding and verdicts | `openai/gpt-5.4-nano` | $0.15 per 1M input tokens, $0.94 per 1M output tokens | Standard model, `paid_only: false` |
| Web search | Exa Search MCP at `https://gen.pollinations.ai/mcp/exa` | $0.007 per search (up to 10 results); cost is read from the `x-pollinations-mcp-cost` header when present | Billed to the same Pollinations balance |

**Quest credit:** both default models are standard (`paid_only: false`), so a user paying
with Quest balance can run the complete default experience. No paid-only model is
required or used.

**Why Exa Search MCP instead of a web-search text model?** When checked, every standard
web-search text model in `/text/models?capabilities=web_search` was `paid_only: true`; the
only non-paid-only web-search entries were community agents (`community/*`). To keep the
default path on standard, Quest-eligible services, Factline pairs a standard text model
with Pollinations' hosted Exa Search MCP, which is billed to the same balance. This gap is
reported in [Pollinations issue #23988](https://github.com/pollinations/pollinations/issues/23988).

If catalog prices change, update `src/config.ts`; estimates and usage lines use the same
constants.

## Limits

| Input | Limit | What the user sees |
| --- | --- | --- |
| Pasted transcript | 14,000 characters (40 minimum) | Live character counter, red over-limit state, clear error before any API call |
| Audio or video length | 12:00 | Duration shown on the file chip; longer clips are refused before transcription, with a suggestion to trim or paste a transcript |
| Media file size | 150 MB total; 50 MB for direct audio upload | Clear error before anything is sent |
| Audio upload formats | MP3, M4A, WAV, WebM, MPEG/MP4 audio (as audio) up to 50 MB | Anything else is decoded locally to WAV |
| Video formats | MP4, WebM, MOV, M4V, MKV (whatever the browser can decode) | Audio is extracted locally; only WAV leaves the browser |
| Claims per run | 6 | Shown in the desk and transcript requirements |
| Transcript sent to the text model | 16,000 characters; long transcripts are cut at a line boundary | "Transcript was shortened to the input limit" note in the result |

## Sign-in, privacy and data flow

- Sign-in uses the official [`@pollinations/ui`](https://www.npmjs.com/package/@pollinations/ui)
  `polli-connect` element, pinned to `0.1.0-alpha.74` from jsDelivr. It runs the OAuth
  flow, keeps the resulting `sk_` key in `sessionStorage` and exposes it as
  `element.apiKey`. Factline reads that property and keeps the key in memory only; it is
  never written to `localStorage` or a cookie.
- Every request goes straight from the browser to `https://gen.pollinations.ai` with the
  user's bearer token. There is no Factline server, no proxy, no analytics and no database.
- Media and transcripts are sent only to Pollinations (for transcription, search and
  checking). Videos are never uploaded anywhere: the browser decodes them and uploads only
  the audio track.
- The balance line (`Quest` / `Paid`) comes from `GET /account/balance` with the `usage`
  scope. If it cannot be read, the desk simply points to the account menu.
- The site is static files in `docs/`, served by GitHub Pages. `docs/` is the Vite build
  output; do not edit it by hand.

## Development

Requirements: Node 20+ (built and tested on Node 24).

```bash
npm install
npm run dev            # http://localhost:5173
npm run typecheck      # tsc --noEmit
npm test               # Vitest unit and integration tests
npm run build          # typecheck + build the static site into docs/
npm run preview        # serve docs/ at http://localhost:4173
```

### Browser check

`tests/browser-check.mjs` drives the built site with Playwright. It checks the demo,
signed-out gating, a simulated `polli-connect` sign-in, a pasted-transcript check, an audio
upload check, the 14,000-character limit, a `402` error state, keyboard-free claim
navigation, copy buttons, the mobile layout at 390 px and console health. All
`gen.pollinations.ai` requests are intercepted and answered with mocks, so it spends no
balance and needs no real sign-in. The `polli-connect` widget and the badge load from
their real CDNs.

```bash
npx playwright install chromium
npm run preview &
BASE_URL=http://localhost:4173/ npm run browser-check
# optional fresh 1600x900 screenshot of the default page:
BASE_URL=http://localhost:4173/ SCREENSHOT_PATH=public/screenshot.png node tests/browser-check.mjs
```

On a bare Linux machine, `npx playwright install --with-deps chromium` installs the
browser's system libraries (requires root). To check the deployed site, set `BASE_URL` to
the Pages URL.

### Verification status

- Unit and integration tests cover transcription request/response handling, claim
  extraction parsing, verdict normalization, source preservation, the "no usable sources"
  and empty-claims cases, API error envelopes, retries and rate limits, usage and cost
  estimates, media helpers, copy text, and the full pipeline against mocked Pollinations
  APIs.
- The browser check passes against the deployed GitHub Pages site and the local build
  (79 checks), including a full mocked live flow through the real `polli-connect` widget
  and real badge asset.
- **Not run in this environment:** real Pollinations API calls (transcription, Exa Search
  MCP, verdicts) and a real OAuth sign-in, because no Pollinations key was available to
  the build environment. Those need one manual pass with a real account.

To do that manual pass: open the live app, click **Sign in with Pollinations**, approve
the budget and scopes, run **See example result** first if you want a zero-cost tour, then
paste a short transcript or upload a short clip and click **Check claims**. A live run
should show the progress panel, `Live check` banner, verdicts, real cited sources and a
usage breakdown.

## Project layout

```text
index.html          single page: desk, verification ledger, how-it-works, footer
src/main.ts         UI controller: sign-in sync, tabs, progress, ledger rendering, copy
src/api.ts          Pollinations client: transcription, chat JSON, Exa MCP, balance, retries
src/pipeline.ts     prompts, claim parsing, verdict rules, verifyClaim, runCheck, copy text
src/media.ts        media detection, duration probe, Web Audio decode, WAV encode
src/demo.ts         canned example transcript and five reference claims
src/config.ts       default models, endpoints, prices, limits
src/styles.css      editorial "verification desk" design system
tests/              Vitest suites and the Playwright browser check
docs/               built static site for GitHub Pages (includes screenshot.png)
```

## Quest and license

Factline was built for Pollinations quest
[#23942 "[QUEST] Check the claims in a video"](https://github.com/pollinations/pollinations/issues/23942).
MIT licensed; see [LICENSE](LICENSE).
