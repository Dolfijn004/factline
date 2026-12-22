/** Shared data shapes for Factline. */

export type Verdict = "supported" | "contradicted" | "unclear" | "not_checkable";

export interface SearchSource {
  /** 1-based position in the search results shown to the verdict model. */
  id: number;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  published?: string;
}

export interface ClaimResult {
  claim: string;
  quote: string;
  timestamp: string | null;
  verdict: Verdict;
  explanation: string;
  sources: SearchSource[];
  sourcesNote: string;
}

export interface UsageSummary {
  sttSeconds: number;
  sttCost: number;
  extractPromptTokens: number;
  extractCompletionTokens: number;
  extractCost: number;
  searchCount: number;
  searchCost: number;
  verdictPromptTokens: number;
  verdictCompletionTokens: number;
  verdictCost: number;
  calls: number;
  totalCost: number;
}

export interface CheckOutcome {
  sourceLabel: string;
  transcriptText: string;
  durationSec?: number;
  claims: ClaimResult[];
  usage: UsageSummary;
  truncated?: boolean;
}

export interface ProgressEvent {
  stage: "prepare" | "transcribe" | "extract" | "check" | "done";
  status: "active" | "done";
  message: string;
  claimIndex?: number;
  claimCount?: number;
  /** 0..1 */
  progress: number;
  spend: number;
  calls: number;
}

export interface Balance {
  known: boolean;
  total: number;
  quest: number | null;
  paid: number | null;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}
