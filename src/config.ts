// Verified against the live Pollinations catalog on 2026-12-22.
// Both default models are standard (paid_only: false), so Quest credit works.

export const MODELS = {
  stt: "microsoft/mai-transcribe-2.5",
  text: "openai/gpt-5.4-nano",
} as const;

export const ENDPOINTS = {
  gen: "https://gen.pollinations.ai",
  exaMcp: "https://gen.pollinations.ai/mcp/exa",
} as const;

export const PRICES = {
  /** microsoft/mai-transcribe-2.5: promptAudioSeconds = $0.000027777778 */
  sttPerSecond: 0.000027777778,
  /** openai/gpt-5.4-nano: promptTextTokens / completionTextTokens */
  textPromptPerToken: 0.00000015,
  textCompletionPerToken: 0.0000009375,
  /** Pollinations-hosted Exa Search MCP: exa.search.v1, up to 10 results */
  exaSearch: 0.007,
} as const;

export const LIMITS = {
  maxTranscriptChars: 14000,
  maxModelTranscriptChars: 16000,
  maxAudioSeconds: 720, // 12:00
  maxMediaMb: 150,
  maxUploadMb: 50,
  maxClaims: 6,
} as const;

export const SITE = {
  name: "Factline",
  repo: "https://github.com/Dolfijn004/factline",
  live: "https://dolfijn004.github.io/factline/",
  quest: "https://github.com/pollinations/pollinations/issues/23942",
} as const;
