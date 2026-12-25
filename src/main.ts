import { friendlyError, getBalance } from "./api";
import { LIMITS, MODELS, PRICES } from "./config";
import { DEMO_OUTCOME } from "./demo";
import { formatBytes, formatClock, formatCount, formatUsd, roundUpCents } from "./format";
import { detectMediaKind, probeDuration, type MediaKind } from "./media";
import {
  buildCopyText,
  estimateRun,
  runCheck,
  usageLines,
  verdictLabel,
  type RunInput,
} from "./pipeline";
import type { Balance, CheckOutcome, ClaimResult, ProgressEvent, Verdict } from "./types";
import "./styles.css";

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function must<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing #${id}`);
  return node as T;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

function shortDate(value: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : value.slice(0, 12);
}

const VERDICT_META: Record<Verdict, { mark: string }> = {
  supported: { mark: "✓" },
  contradicted: { mark: "✕" },
  unclear: { mark: "?" },
  not_checkable: { mark: "–" },
};

const VERDICT_ORDER: Verdict[] = ["supported", "contradicted", "unclear", "not_checkable"];

// ---------------------------------------------------------------------------
// Elements and state
// ---------------------------------------------------------------------------

const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-mode]"));
const panelUpload = must("panel-upload");
const panelPaste = must("panel-paste");
const dropzone = must<HTMLButtonElement>("dropzone");
const fileInput = must<HTMLInputElement>("media-input");
const fileChip = must("file-chip");
const fileError = must("file-error");
const textarea = must<HTMLTextAreaElement>("transcript-input");
const countEl = must("transcript-count");
const pasteNote = must("transcript-note");
const estimateLine = must("estimate-line");
const runButton = must<HTMLButtonElement>("run-button");
const exampleButton = must<HTMLButtonElement>("example-button");
const accountLine = must("account-line");
const runError = must("run-error");
const board = must("board");
const boardBanner = must("board-banner");
const progressPanel = must("progress-panel");
const progressSteps = must<HTMLOListElement>("progress-steps");
const progressMessage = must("progress-message");
const progressBar = must("progress-bar");
const progressTrack = progressPanel.querySelector<HTMLElement>('[role="progressbar"]');
const progressSpend = must("progress-spend");
const ledger = must("ledger");
const connectEl = document.querySelector("polli-connect") as
  | (HTMLElement & { apiKey?: string | null })
  | null;

type Mode = "upload" | "paste";
type View = { kind: "demo" | "live"; outcome: CheckOutcome };

let mode: Mode = "upload";
let picked: {
  file: File;
  kind: MediaKind;
  durationSec: number | null;
  note: string | null;
} | null = null;
let apiKey: string | null = null;
let balance: Balance | null = null;
let running = false;
let view: View = { kind: "demo", outcome: DEMO_OUTCOME };
let activeClaim = 0;

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

function setMode(next: Mode): void {
  mode = next;
  for (const tab of tabs) {
    const active = tab.dataset.mode === next;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    tab.classList.toggle("is-active", active);
  }
  panelUpload.hidden = next !== "upload";
  panelPaste.hidden = next !== "paste";
  updateEstimate();
}

for (const tab of tabs) {
  tab.addEventListener("click", () => setMode(tab.dataset.mode === "paste" ? "paste" : "upload"));
  tab.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const index = tabs.indexOf(tab);
    const next = tabs[(index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
    next.focus();
    setMode(next.dataset.mode === "paste" ? "paste" : "upload");
  });
}

// ---------------------------------------------------------------------------
// File intake
// ---------------------------------------------------------------------------

function showFileError(message: string): void {
  fileError.textContent = message;
  fileError.hidden = false;
}

function hideFileError(): void {
  fileError.hidden = true;
  fileError.textContent = "";
}

function renderFileChip(): void {
  if (!picked) {
    fileChip.hidden = true;
    fileChip.replaceChildren();
    return;
  }
  const { file, kind, durationSec, note } = picked;
  const badge = el("span", `file-badge file-badge--${kind}`, kind === "video" ? "VIDEO" : "AUDIO");
  const info = el("div", "file-info");
  info.append(el("strong", "file-name", file.name));
  const metaParts = [durationSec !== null ? formatClock(durationSec) : null, formatBytes(file.size)].filter(
    (part): part is string => Boolean(part),
  );
  info.append(el("span", "file-meta", metaParts.join(" · ")));
  if (note) info.append(el("span", "file-note", note));
  const remove = el("button", "btn-remove", "Remove");
  remove.type = "button";
  remove.id = "file-remove";
  remove.setAttribute("aria-label", `Remove ${file.name}`);
  fileChip.replaceChildren(badge, info, remove);
  fileChip.hidden = false;
}

async function handleFile(file: File): Promise<void> {
  clearRunError();
  hideFileError();
  if (running) return;
  picked = null;
  renderFileChip();
  if (file.size === 0) {
    showFileError("This file is empty. Choose another file.");
    updateEstimate();
    return;
  }
  if (file.size > LIMITS.maxMediaMb * 1024 * 1024) {
    showFileError(
      `This file is ${formatBytes(file.size)}. The limit is ${LIMITS.maxMediaMb} MB. Choose a shorter clip.`,
    );
    updateEstimate();
    return;
  }
  const kind = detectMediaKind(file, file.name);
  const duration = await probeDuration(file, kind);
  if (duration !== null && duration > LIMITS.maxAudioSeconds + 0.5) {
    showFileError(
      `This clip is ${formatClock(duration)} long. The limit is ${formatClock(LIMITS.maxAudioSeconds)}. Trim it or paste a transcript.`,
    );
    updateEstimate();
    return;
  }
  picked = {
    file,
    kind,
    durationSec: duration,
    note:
      duration === null
        ? "Could not read the duration before running. It will be checked when you run; clips over 12:00 stop before transcription."
        : null,
  };
  renderFileChip();
  updateEstimate();
}

dropzone.addEventListener("click", () => {
  if (!running) fileInput.click();
});

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  if (file) void handleFile(file);
});

for (const eventName of ["dragenter", "dragover"]) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    if (!running) dropzone.classList.add("is-dragging");
  });
}
for (const eventName of ["dragleave", "dragend"]) {
  dropzone.addEventListener(eventName, () => dropzone.classList.remove("is-dragging"));
}
dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropzone.classList.remove("is-dragging");
  if (running) return;
  const file = event.dataTransfer?.files?.[0];
  if (file) void handleFile(file);
});

fileChip.addEventListener("click", (event) => {
  if (!(event.target as HTMLElement).closest("#file-remove")) return;
  picked = null;
  fileInput.value = "";
  hideFileError();
  renderFileChip();
  updateEstimate();
  clearRunError();
});

// ---------------------------------------------------------------------------
// Transcript intake
// ---------------------------------------------------------------------------

function onTextareaInput(): void {
  const length = textarea.value.length;
  countEl.textContent = `${formatCount(length)} / ${formatCount(LIMITS.maxTranscriptChars)} characters`;
  const over = length > LIMITS.maxTranscriptChars;
  countEl.classList.toggle("is-over", over);
  textarea.classList.toggle("is-over", over);
  pasteNote.classList.toggle("is-over", over);
  const excess = length - LIMITS.maxTranscriptChars;
  pasteNote.textContent = over
    ? `Too long by ${formatCount(excess)} ${excess === 1 ? "character" : "characters"}. Trim it or upload a shorter clip.`
    : "Up to 6 claims are checked per run.";
  if (mode === "paste") updateEstimate();
}

textarea.addEventListener("input", onTextareaInput);

// ---------------------------------------------------------------------------
// Cost estimate and account
// ---------------------------------------------------------------------------

function updateEstimate(): void {
  let headline = "Add a clip or transcript to see the cost estimate.";
  let detail = "";
  if (mode === "upload" && picked) {
    const est = estimateRun({
      audioSeconds: picked.durationSec ?? LIMITS.maxAudioSeconds,
    });
    headline = `Estimated max cost: ${formatUsd(roundUpCents(est.total))}`;
    detail = [
      `up to ${est.claimCount} claims`,
      `transcription ${picked.durationSec !== null ? `(${formatClock(picked.durationSec)})` : "(up to 12:00)"}`,
      `${formatUsd(est.searches)} of web searches`,
    ].join(" · ");
  } else if (mode === "paste" && textarea.value.trim().length > 0) {
    const est = estimateRun({ transcriptChars: textarea.value.length });
    headline = `Estimated max cost: ${formatUsd(roundUpCents(est.total))}`;
    detail = `up to ${est.claimCount} claims · ${formatUsd(est.searches)} of web searches + model calls`;
  }
  estimateLine.replaceChildren(el("strong", undefined, headline));
  if (detail) estimateLine.append(el("span", "estimate-detail", detail));
}

function renderAccount(): void {
  accountLine.replaceChildren();
  accountLine.classList.toggle("is-signed-in", Boolean(apiKey));
  if (!apiKey) {
    accountLine.textContent =
      "Sign in with Pollinations to run a live check. You pay from your own balance. The example works without an account.";
    return;
  }
  accountLine.append(el("strong", undefined, "Signed in with Pollinations."));
  if (balance?.known) {
    const parts: string[] = [];
    if (balance.quest !== null) parts.push(`Quest ${formatUsd(balance.quest)}`);
    if (balance.paid !== null) parts.push(`Paid ${formatUsd(balance.paid)}`);
    accountLine.append(
      parts.length > 0
        ? ` Balance: ${parts.join(" · ")}.`
        : ` Balance: ${formatUsd(balance.total)}.`,
    );
  } else {
    accountLine.append(" Your balance is in the account menu.");
  }
}

async function refreshBalance(): Promise<void> {
  const key = apiKey;
  if (!key) return;
  const result = await getBalance(key);
  if (apiKey !== key) return;
  balance = result;
  renderAccount();
}

function syncAuth(): void {
  const next = connectEl?.apiKey ?? null;
  if (next === apiKey) return;
  apiKey = next;
  balance = null;
  renderAccount();
  if (apiKey) void refreshBalance();
}

function focusConnect(): void {
  connectEl?.classList.add("needs-sign-in");
  window.setTimeout(() => connectEl?.classList.remove("needs-sign-in"), 1800);
  connectEl?.scrollIntoView({ behavior: "smooth", block: "center" });
  connectEl?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
}

connectEl?.addEventListener("change", syncAuth);
window.addEventListener("focus", syncAuth);
syncAuth();
window.setTimeout(syncAuth, 400);
window.setTimeout(syncAuth, 1500);

// ---------------------------------------------------------------------------
// Errors and banners
// ---------------------------------------------------------------------------

function showRunError(message: string): void {
  runError.textContent = message;
  runError.hidden = false;
}

function clearRunError(): void {
  runError.hidden = true;
  runError.textContent = "";
}

function setBanner(kind: "demo" | "live" | "running" | "error", message?: string): void {
  const copy: Record<string, [string, string]> = {
    demo: [
      "Example demo",
      "Canned sample result. No live models ran and no credit was used. Links point to real reference pages.",
    ],
    live: [
      "Live check",
      "Paid from your Pollinations balance. Costs are estimated from reported usage and catalog prices.",
    ],
    running: ["Live check", "Requests go straight from your browser to Pollinations."],
    error: ["Check stopped", message ?? "Something went wrong."],
  };
  const [label, text] = copy[kind];
  const banner = el("div", `board-banner board-banner--${kind}`);
  banner.setAttribute("role", kind === "error" ? "alert" : "note");
  banner.append(el("strong", "banner-label", label), el("span", "banner-text", text));
  boardBanner.replaceChildren(banner);
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

type StepKey = "prepare" | "transcribe" | "extract" | "check";
let steps: { key: StepKey; label: string; status: "pending" | "active" | "done" }[] = [];

function beginProgress(kind: "text" | "media"): void {
  const list: { key: StepKey; label: string }[] =
    kind === "media"
      ? [
          { key: "prepare", label: "Prepare audio in your browser" },
          { key: "transcribe", label: "Transcribe with Pollinations" },
          { key: "extract", label: "Find checkable claims" },
          { key: "check", label: "Search the web and judge each claim" },
        ]
      : [
          { key: "extract", label: "Find checkable claims" },
          { key: "check", label: "Search the web and judge each claim" },
        ];
  steps = list.map((step) => ({ ...step, status: "pending" as const }));
  progressPanel.hidden = false;
  ledger.hidden = true;
  setBanner("running");
  renderProgress({
    stage: kind === "media" ? "prepare" : "extract",
    status: "active",
    message: "Starting the check…",
    progress: 0.01,
    spend: 0,
    calls: 0,
  });
}

function renderProgress(event: ProgressEvent): void {
  progressPanel.hidden = false;
  if (event.stage === "done") {
    for (const step of steps) step.status = "done";
  } else {
    const index = steps.findIndex((step) => step.key === event.stage);
    if (index >= 0) {
      for (let i = 0; i < steps.length; i++) {
        if (i < index) steps[i].status = "done";
        if (i === index) steps[i].status = event.status === "done" ? "done" : "active";
      }
    }
  }

  progressSteps.replaceChildren(
    ...steps.map((step) => {
      const li = el("li", `step step--${step.status}`);
      const dot = el("span", "step-dot", step.status === "done" ? "✓" : step.status === "active" ? "●" : "○");
      dot.setAttribute("aria-hidden", "true");
      li.append(dot, el("span", "step-label", step.label));
      if (step.key === "check" && event.claimCount) {
        const done = Math.min(event.claimIndex ?? 0, event.claimCount);
        li.append(el("span", "step-meta", `${done} / ${event.claimCount}`));
      }
      return li;
    }),
  );

  progressMessage.textContent = event.message;
  const percent = Math.round(Math.min(1, Math.max(0, event.progress)) * 100);
  progressBar.style.width = `${percent}%`;
  progressTrack?.setAttribute("aria-valuenow", String(percent));
  progressSpend.textContent = `Est. spend ${formatUsd(event.spend)} · ${event.calls} ${event.calls === 1 ? "call" : "calls"}`;
}

function hideProgress(): void {
  progressPanel.hidden = true;
}

// ---------------------------------------------------------------------------
// Ledger rendering
// ---------------------------------------------------------------------------

function buildTranscriptDetails(outcome: CheckOutcome): HTMLElement {
  const details = el("details", "transcript-details");
  details.append(el("summary", undefined, "View transcript used"));
  if (outcome.truncated) {
    details.append(
      el("p", "fine-print", "The transcript was shortened to the input limit for checking."),
    );
  }
  details.append(el("pre", "transcript-text", outcome.transcriptText));
  return details;
}

function buildUsageDetails(outcome: CheckOutcome): HTMLElement {
  const details = el("details", "usage-details");
  details.append(
    el("summary", undefined, `Usage & cost estimate · ${formatUsd(outcome.usage.totalCost)}`),
  );
  const list = el("ul", "usage-list");
  for (const line of usageLines(outcome.usage)) {
    const li = el("li");
    const left = el("span");
    left.append(el("strong", undefined, line.label), el("span", "usage-detail", ` ${line.detail}`));
    li.append(left, el("span", "usage-cost mono", formatUsd(line.cost)));
    list.append(li);
  }
  details.append(list);
  details.append(
    el(
      "p",
      "fine-print",
      `Estimated from reported usage and catalog prices (checked 22 Dec 2026): ${formatUsd(PRICES.exaSearch)} per Exa search, ${formatUsd(PRICES.sttPerSecond * 3600)} per audio hour for transcription, and token rates for ${MODELS.text}. Final charges can differ slightly.`,
    ),
  );
  return details;
}

function renderEmptyLedger(outcome: CheckOutcome, demo: boolean): void {
  const wrap = el("div", "empty-state");
  wrap.append(
    el("p", "eyebrow", demo ? "Example result" : "Result"),
    el("h3", undefined, "No checkable claims found"),
    el(
      "p",
      "empty-text",
      "The claim finder did not find factual statements it can check against public sources. Try another section, add more context, or upload a longer clip.",
    ),
  );
  ledger.append(wrap, buildTranscriptDetails(outcome));
  if (!demo) ledger.append(buildUsageDetails(outcome));
}

function renderLedger(): void {
  const { outcome } = view;
  const demo = view.kind === "demo";
  const claims = outcome.claims;
  ledger.replaceChildren();
  ledger.hidden = false;

  if (claims.length === 0) {
    renderEmptyLedger(outcome, demo);
    return;
  }

  const head = el("div", "ledger-head");
  const titleWrap = el("div");
  titleWrap.append(
    el("p", "eyebrow", demo ? "Example result · canned sample" : "Result"),
    el(
      "h3",
      "ledger-heading",
      `${claims.length} ${claims.length === 1 ? "claim" : "claims"} checked`,
    ),
  );
  const tally = el("ul", "tally");
  tally.setAttribute("aria-label", "Verdict summary");
  for (const verdict of VERDICT_ORDER) {
    const count = claims.filter((claim) => claim.verdict === verdict).length;
    if (count === 0) continue;
    const li = el("li", `tally-chip tally-chip--${verdict}`);
    const mark = el("span", "tally-mark", VERDICT_META[verdict].mark);
    mark.setAttribute("aria-hidden", "true");
    li.append(mark, `${count} ${verdictLabel(verdict)}`);
    tally.append(li);
  }
  head.append(titleWrap, tally);
  ledger.append(head);

  const meta = el("p", "run-meta");
  const metaParts = [outcome.sourceLabel];
  if (outcome.durationSec) metaParts.push(formatClock(outcome.durationSec));
  metaParts.push(`${claims.length} ${claims.length === 1 ? "claim" : "claims"}`);
  metaParts.push(
    demo
      ? "Canned sample · no credit used"
      : `${outcome.usage.calls} API ${outcome.usage.calls === 1 ? "call" : "calls"} · ${formatUsd(outcome.usage.totalCost)} est.`,
  );
  meta.textContent = metaParts.join(" · ");
  if (demo) meta.append(" ", el("span", "stamp", "Example"));
  ledger.append(meta);

  const body = el("div", "ledger-body");
  const nav = el("nav", "claim-nav");
  nav.setAttribute("aria-label", "Claims in this check");
  nav.id = "claim-nav";

  const controls = el("div", "nav-controls");
  const prev = el("button", "nav-arrow", "←");
  prev.type = "button";
  prev.dataset.nav = "prev";
  prev.setAttribute("aria-label", "Previous claim");
  const position = el("span", "nav-position", `Claim 1 of ${claims.length}`);
  position.id = "nav-position";
  const next = el("button", "nav-arrow", "→");
  next.type = "button";
  next.dataset.nav = "next";
  next.setAttribute("aria-label", "Next claim");
  controls.append(prev, position, next);

  const list = el("ol", "claim-list");
  claims.forEach((claim, index) => {
    const li = el("li");
    const button = el("button", "claim-tab");
    button.type = "button";
    button.dataset.claim = String(index);
    const number = el("span", "claim-tab-no", String(index + 1).padStart(2, "0"));
    const dot = el("span", `verdict-dot verdict-dot--${claim.verdict}`);
    dot.setAttribute("aria-hidden", "true");
    const textWrap = el("span", "claim-tab-text");
    textWrap.append(
      el("span", "claim-tab-quote", shorten(claim.claim, 72)),
      el("span", "claim-tab-verdict", verdictLabel(claim.verdict)),
    );
    button.append(number, dot, textWrap);
    button.addEventListener("click", () => selectClaim(index));
    li.append(button);
    list.append(li);
  });
  nav.append(controls, list);

  const card = el("article", "claim-card");
  card.id = "claim-card";
  card.setAttribute("aria-live", "polite");
  body.append(nav, card);
  ledger.append(body);
  ledger.append(buildTranscriptDetails(outcome));
  if (!demo) ledger.append(buildUsageDetails(outcome));

  paintClaim();
}

function selectClaim(index: number): void {
  const claims = view.outcome.claims;
  if (index < 0 || index >= claims.length || index === activeClaim) return;
  activeClaim = index;
  paintClaim();
}

function paintClaim(): void {
  const claims = view.outcome.claims;
  const claim: ClaimResult | undefined = claims[activeClaim];
  const card = document.getElementById("claim-card");
  if (!claim || !card) return;
  const demo = view.kind === "demo";

  document.querySelectorAll<HTMLButtonElement>(".claim-tab").forEach((button, index) => {
    const active = index === activeClaim;
    button.classList.toggle("is-active", active);
    if (active) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  });
  const position = document.getElementById("nav-position");
  if (position) position.textContent = `Claim ${activeClaim + 1} of ${claims.length}`;
  const prev = ledger.querySelector<HTMLButtonElement>('[data-nav="prev"]');
  const next = ledger.querySelector<HTMLButtonElement>('[data-nav="next"]');
  if (prev) prev.disabled = activeClaim === 0;
  if (next) next.disabled = activeClaim === claims.length - 1;

  card.replaceChildren();

  const top = el("div", "claim-top");
  if (claim.timestamp) {
    const chip = el("span", "timestamp-chip");
    chip.append(
      el("span", "timestamp-label", "In the clip"),
      el("span", "timestamp-value mono", claim.timestamp),
    );
    top.append(chip);
  } else {
    top.append(el("span", "timestamp-chip timestamp-chip--none", "No timestamp"));
  }
  const stamp = el("span", `verdict-stamp verdict-stamp--${claim.verdict}`);
  const mark = el("span", "stamp-mark", VERDICT_META[claim.verdict].mark);
  mark.setAttribute("aria-hidden", "true");
  stamp.append(mark, verdictLabel(claim.verdict));
  top.append(stamp, el("span", "claim-counter", `Claim ${activeClaim + 1} / ${claims.length}`));
  card.append(top);

  card.append(el("h3", "claim-text", claim.claim));

  if (claim.quote) {
    const quote = el("blockquote", "claim-quote");
    quote.append(el("p", undefined, `“${claim.quote}”`), el("cite", undefined, "Said in the clip"));
    card.append(quote);
  }

  const why = el("div", "claim-why");
  why.append(el("p", "eyebrow", "Why this verdict"), el("p", "claim-explanation", claim.explanation));
  card.append(why);

  const sourcesWrap = el("div", "claim-sources");
  const sourcesHead = el("div", "sources-head");
  sourcesHead.append(
    el("h4", undefined, `Sources (${claim.sources.length})`),
    el("span", "sources-note", claim.sourcesNote),
  );
  sourcesWrap.append(sourcesHead);
  if (claim.sources.length > 0) {
    const list = el("ol", "source-list");
    claim.sources.forEach((source, index) => {
      const li = el("li", "source-item");
      const link = el("a", "source-link");
      link.href = source.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.setAttribute(
        "aria-label",
        `${source.title} (opens ${source.domain} in a new tab)`,
      );
      const number = el("span", "source-number mono", String(index + 1));
      number.setAttribute("aria-hidden", "true");
      const main = el("span", "source-main");
      main.append(el("span", "source-title", source.title));
      const metaText = [
        source.domain,
        source.published ? shortDate(source.published) : null,
        "↗",
      ]
        .filter((part): part is string => Boolean(part))
        .join(" · ");
      main.append(el("span", "source-meta mono", metaText));
      link.append(number, main);
      li.append(link);
      if (source.snippet) li.append(el("p", "source-snippet", source.snippet));
      list.append(li);
    });
    sourcesWrap.append(list);
  } else {
    const message =
      claim.sourcesNote === "No usable sources found."
        ? "No usable sources were found, so this claim stays unclear."
        : claim.sourcesNote;
    sourcesWrap.append(el("p", "no-sources", message));
  }
  card.append(sourcesWrap);

  const actions = el("div", "claim-actions");
  const copyButton = el("button", "btn btn-copy", "Copy claim + verdict");
  copyButton.type = "button";
  copyButton.id = "copy-claim";
  const feedback = el("span", "copy-feedback");
  feedback.id = "copy-feedback";
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  copyButton.addEventListener("click", async () => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(buildCopyText(claim, { demo }));
      copied = true;
    } catch {
      copied = false;
    }
    if (copied) {
      copyButton.textContent = "Copied";
      feedback.textContent = "Claim, verdict and sources copied.";
      window.setTimeout(() => {
        copyButton.textContent = "Copy claim + verdict";
      }, 1600);
    } else {
      feedback.textContent = "Copy failed. Your browser blocked clipboard access.";
    }
  });
  actions.append(copyButton, feedback);
  card.append(actions);
}

function renderBoardError(message: string): void {
  setBanner("error", message);
  ledger.hidden = false;
  ledger.replaceChildren();
  const wrap = el("div", "empty-state");
  wrap.append(
    el("p", "eyebrow", "Live check stopped"),
    el("h3", undefined, "We could not finish this check."),
    el("p", "empty-text", message),
    el(
      "p",
      "fine-print",
      "Try again with a shorter clip or transcript, or open the example result from the desk.",
    ),
  );
  ledger.append(wrap);
}

ledger.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-nav]");
  if (!button || button.disabled) return;
  selectClaim(activeClaim + (button.dataset.nav === "next" ? 1 : -1));
});

ledger.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const target = event.target as HTMLElement;
  if (target.closest("input, textarea, select")) return;
  if (event.key === "ArrowLeft" && activeClaim > 0) {
    selectClaim(activeClaim - 1);
    event.preventDefault();
  } else if (event.key === "ArrowRight" && activeClaim < view.outcome.claims.length - 1) {
    selectClaim(activeClaim + 1);
    event.preventDefault();
  }
});

// ---------------------------------------------------------------------------
// Run and example actions
// ---------------------------------------------------------------------------

async function handleRun(): Promise<void> {
  if (running) return;
  clearRunError();
  if (!apiKey) {
    showRunError(
      "Sign in with Pollinations to run a live check. The example result works without signing in.",
    );
    focusConnect();
    return;
  }
  let input: RunInput;
  if (mode === "upload") {
    if (!picked) {
      showRunError(
        "Choose an audio or video file first. Drop a file on the upload box or click it to pick one.",
      );
      dropzone.focus();
      return;
    }
    input = {
      kind: "media",
      mediaKind: picked.kind,
      file: picked.file,
      filename: picked.file.name,
      durationSec: picked.durationSec,
    };
  } else {
    const text = textarea.value.trim();
    if (text.length < 40) {
      showRunError("Paste at least a sentence or two (40 characters or more).");
      textarea.focus();
      return;
    }
    if (text.length > LIMITS.maxTranscriptChars) {
      showRunError(
        `This transcript is ${formatCount(text.length)} characters. The limit is ${formatCount(LIMITS.maxTranscriptChars)}. Trim it or upload a shorter clip.`,
      );
      textarea.focus();
      return;
    }
    input = { kind: "text", text };
  }

  running = true;
  runButton.disabled = true;
  exampleButton.disabled = true;
  runButton.textContent = "Checking…";
  board.classList.add("is-running");
  beginProgress(input.kind === "media" ? "media" : "text");
  if (window.matchMedia("(max-width: 1080px)").matches) {
    board.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  try {
    const outcome = await runCheck({
      apiKey,
      input,
      onProgress: (event) => renderProgress(event),
    });
    view = { kind: "live", outcome };
    activeClaim = 0;
    hideProgress();
    setBanner("live");
    renderLedger();
    void refreshBalance();
  } catch (error) {
    const message = friendlyError(error);
    showRunError(message);
    hideProgress();
    renderBoardError(message);
  } finally {
    running = false;
    board.classList.remove("is-running");
    runButton.disabled = false;
    exampleButton.disabled = false;
    runButton.textContent = "Check claims";
  }
}

runButton.addEventListener("click", () => {
  void handleRun();
});

exampleButton.addEventListener("click", () => {
  if (running) return;
  clearRunError();
  hideProgress();
  view = { kind: "demo", outcome: DEMO_OUTCOME };
  activeClaim = 0;
  setBanner("demo");
  renderLedger();
  board.scrollIntoView({ behavior: "smooth", block: "start" });
});

// ---------------------------------------------------------------------------
// Initial paint
// ---------------------------------------------------------------------------

setMode("upload");
onTextareaInput();
renderFileChip();
renderAccount();
setBanner("demo");
renderLedger();
updateEstimate();
