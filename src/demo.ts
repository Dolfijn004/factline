import { emptyUsage } from "./pipeline";
import type { CheckOutcome, ClaimResult, SearchSource } from "./types";

/**
 * Canned example shown in the ledger on first load.
 * All verdicts and explanations are written by hand for demonstration.
 * Every source URL is a real reference page, checked on 2026-12-22.
 */
export const DEMO_TRANSCRIPT = `[00:06] HOST: First up, the Eiffel Tower. With its antenna, it stands about 330 metres tall.
[00:21] HOST: And a lot of people still think the Great Wall of China is visible from the Moon.
[00:38] GUEST: Another old one is that humans only use ten percent of their brains.
[00:55] GUEST: Some studies suggest coffee can protect your heart, though others say the evidence is mixed.
[01:12] HOST: Honestly, this is the best news podcast in the world.`;

function source(
  id: number,
  title: string,
  url: string,
  snippet: string,
): SearchSource {
  return {
    id,
    title,
    url,
    domain: new URL(url).hostname.replace(/^www\./, ""),
    snippet,
  };
}

const DEMO_CLAIMS: ClaimResult[] = [
  {
    claim: "The Eiffel Tower is about 330 metres tall, about as tall as an 81-storey building.",
    quote: "With its antenna, it stands about 330 metres tall.",
    timestamp: "00:06",
    verdict: "supported",
    explanation:
      "The cited encyclopedia entry gives the tower's height as 330 metres (1,083 ft), or roughly an 81-storey building.",
    sources: [
      source(
        1,
        "Eiffel Tower - Wikipedia",
        "https://en.wikipedia.org/wiki/Eiffel_Tower",
        "The tower is 330 metres (1,083 ft) tall, about the same height as an 81-storey building, and the tallest structure in Paris.",
      ),
    ],
    sourcesNote: "Cited as the basis for this verdict.",
  },
  {
    claim: "The Great Wall of China can be seen with the naked eye from the Moon.",
    quote: "the Great Wall of China is visible from the Moon",
    timestamp: "00:21",
    verdict: "contradicted",
    explanation:
      "The cited source states directly that the Great Wall cannot be seen with the naked eye from the Moon, and calls the idea a debunked myth.",
    sources: [
      source(
        1,
        "Great Wall of China - Wikipedia",
        "https://en.wikipedia.org/wiki/Great_Wall_of_China",
        "The Great Wall of China cannot be seen by the naked human eye from the Moon… Even though the myth has been thoroughly debunked, it is still ingrained in popular culture.",
      ),
    ],
    sourcesNote: "Cited as the basis for this verdict.",
  },
  {
    claim: "Humans use only ten percent of their brains.",
    quote: "humans only use ten percent of their brains",
    timestamp: "00:38",
    verdict: "contradicted",
    explanation:
      "The cited article explains that the ten-percent idea is a myth: brain mapping shows that all areas of the brain have a function and are used nearly all the time.",
    sources: [
      source(
        1,
        "Ten-percent-of-the-brain myth - Wikipedia",
        "https://en.wikipedia.org/wiki/Ten-percent-of-the-brain_myth",
        "The popular notion that large parts of the brain remain unused, and could subsequently be 'activated', rests in folklore and not science… all areas of the brain have a function and that they are used nearly all the time.",
      ),
    ],
    sourcesNote: "Cited as the basis for this verdict.",
  },
  {
    claim: "Drinking coffee every day protects your heart.",
    quote: "Some studies suggest coffee can protect your heart, though others say the evidence is mixed.",
    timestamp: "00:55",
    verdict: "unclear",
    explanation:
      "The cited review says regular coffee may reduce the risk of some cardiovascular diseases, but notes that the studies vary widely. It does not show that coffee protects every drinker's heart.",
    sources: [
      source(
        1,
        "Health effects of coffee - Wikipedia",
        "https://en.wikipedia.org/wiki/Health_effects_of_coffee",
        "The health effects of coffee consumption are varied and include both potential benefits and health risks… regular coffee consumption may reduce the risk of type 2 diabetes, stroke, and other cardiovascular diseases, although considerable heterogeneity exists in the studies to date.",
      ),
    ],
    sourcesNote: "Reviewed; the evidence is mixed.",
  },
  {
    claim: "This is the best news podcast in the world.",
    quote: "Honestly, this is the best news podcast in the world.",
    timestamp: "01:12",
    verdict: "not_checkable",
    explanation:
      "This is a statement of taste, not a factual claim that public sources can confirm or refute.",
    sources: [],
    sourcesNote: "Not a verifiable factual claim, so no sources apply.",
  },
];

export const DEMO_OUTCOME: CheckOutcome = {
  sourceLabel: "Example demo · fictional podcast clip",
  transcriptText: DEMO_TRANSCRIPT,
  durationSec: 78,
  claims: DEMO_CLAIMS,
  usage: emptyUsage(),
};
