import { createHash, randomUUID } from "node:crypto";
import type {
  CandidateGenerationDiagnostic,
  ClipCandidate,
  ProviderProvenance,
  TranscriptSegment
} from "../shared/domain.js";

export const CANDIDATE_ALGORITHM_VERSION = "segment-windows-v2";
export const CANDIDATE_SCORING_VERSION = "quality-floors-v1";
export const CANDIDATE_DEDUPLICATION_VERSION = "overlap-0.35+jaccard-0.88-v1";
export const CANDIDATE_GENERATION_VERSION = [
  CANDIDATE_ALGORITHM_VERSION,
  CANDIDATE_SCORING_VERSION,
  CANDIDATE_DEDUPLICATION_VERSION
].join("+");
export const CANDIDATE_MINIMUM_COUNT = 5;
export const CANDIDATE_MIN_DURATION_MS = 20_000;
export const CANDIDATE_MAX_DURATION_MS = 90_000;
export const CANDIDATE_SCORE_FLOOR = 0.55;
export const CANDIDATE_COHERENCE_FLOOR = 0.60;
export const CANDIDATE_INDEPENDENCE_FLOOR = 0.55;

export interface CandidateGenerationContext {
  episodeId: string;
  transcriptRevision: number;
  segments: TranscriptSegment[];
  count?: number;
  mode?: "heuristic";
}

export interface AnalysisHighlight {
  startMs: number;
  endMs: number;
  title: string;
  reason: string;
  scores: ClipCandidate["scores"];
}

export interface AnalysisCandidateGenerationContext {
  episodeId: string;
  transcriptRevision: number;
  segments: TranscriptSegment[];
  count?: number;
  mode: "analysis";
  analysisArtifactId: string;
  provider: ProviderProvenance;
  highlights: AnalysisHighlight[];
}

const hookTerms = /\b(here'?s|why|how|secret|mistake|never|always|most|best|worst|imagine|surprising|truth)\b/i;
const payoffTerms = /\b(therefore|so that|the result|which means|because|finally|lesson|takeaway)\b/i;
const contrastTerms = /\b(but|instead|actually)\b/i;
const SEMANTIC_DUPLICATE_JACCARD = 0.88;
const componentOrder: Array<keyof ClipCandidate["scores"]> = [
  "hook", "coherence", "payoff", "independence", "delivery", "visualActivity"
];
const componentWeights: Record<keyof ClipCandidate["scores"], number> = {
  hook: 0.25,
  coherence: 0.20,
  payoff: 0.20,
  independence: 0.20,
  delivery: 0.10,
  visualActivity: 0.05
};

export function generateCandidates(
  context: CandidateGenerationContext | AnalysisCandidateGenerationContext
): { candidates: ClipCandidate[]; diagnostic: CandidateGenerationDiagnostic } {
  const requestedCount = Math.min(10, Math.max(5, context.count ?? 8));
  const rejections = { duration: 0, quality: 0, overlap: 0, semanticDuplication: 0 };
  let eligibleWindowCount = 0;
  const proposals: ClipCandidate[] = [];

  if (context.mode === "analysis") {
    for (const highlight of context.highlights) {
      const aligned = alignHighlight(context.segments, highlight);
      if (!aligned) {
        rejections.duration++;
        continue;
      }
      eligibleWindowCount++;
      const proposal = candidateFromSegments(context, aligned, highlight.scores, {
        topic: highlight.title,
        reason: highlight.reason,
        artifactId: context.analysisArtifactId,
        provider: context.provider
      });
      if (passesQuality(proposal)) proposals.push(proposal);
      else rejections.quality++;
    }
  } else {
    return generateHeuristicCandidates(context, requestedCount);
  }

  proposals.sort(compareCandidates);
  const clusters = clusterProposals(proposals);
  const representatives = clusters.map((cluster) => {
    const sorted = cluster.map((index) => proposals[index]!).sort(compareCandidates);
    const representative = sorted[0]!;
    const temporalDuplicates = sorted.slice(1).filter(
      (candidate) => intersectionRatio(representative, candidate) > 0.35
    ).length;
    rejections.overlap += temporalDuplicates;
    rejections.semanticDuplication += sorted.length - 1 - temporalDuplicates;
    return {
      ...representative,
      duplicateGroup: duplicateGroupFor(sorted)
    };
  }).sort(compareCandidates);
  return withDiagnostic(
    representatives.slice(0, requestedCount), requestedCount, eligibleWindowCount, rejections
  );
}

function withDiagnostic(
  candidates: ClipCandidate[],
  requestedCount: number,
  eligibleWindowCount: number,
  rejections: { duration: number; quality: number; overlap: number; semanticDuplication: number }
): { candidates: ClipCandidate[]; diagnostic: CandidateGenerationDiagnostic } {
  const diagnostic: CandidateGenerationDiagnostic = candidates.length >= CANDIDATE_MINIMUM_COUNT
    ? { sufficient: true, requestedCount, generatedCount: candidates.length }
    : {
      sufficient: false,
      code: "INSUFFICIENT_MATERIAL",
      minimumCandidateCount: CANDIDATE_MINIMUM_COUNT,
      requestedCount,
      generatedCount: candidates.length,
      eligibleWindowCount,
      rejectionCounts: rejections
    };
  return { candidates, diagnostic };
}

interface WindowProposal {
  start: number;
  end: number;
  startMs: number;
  endMs: number;
  scores: ClipCandidate["scores"];
  score: number;
  /** Distinct normalized tokens in the window. */
  tokenCount: number;
  /** Offset of this window's token bitmap in the shared signature array. */
  signature: number;
}

const SIGNATURE_WORDS = 8;

/**
 * Scores every segment window from per-segment facts, and only builds transcripts for the clusters
 * that are returned. Selection is identical to scoring and comparing full transcripts pairwise.
 */
function generateHeuristicCandidates(
  context: CandidateGenerationContext,
  requestedCount: number
): { candidates: ClipCandidate[]; diagnostic: CandidateGenerationDiagnostic } {
  const { segments } = context;
  const rejections = { duration: 0, quality: 0, overlap: 0, semanticDuplication: 0 };
  let eligibleWindowCount = 0;

  const vocabulary = new Map<string, number>();
  const facts = segments.map((segment) => {
    const text = segment.text.trim();
    const tokens = normalizedTokens(text).map((token) => {
      let id = vocabulary.get(token);
      if (id === undefined) vocabulary.set(token, id = vocabulary.size);
      return id;
    });
    return {
      text,
      tokens,
      words: text.split(/\s+/).filter(Boolean).length,
      hook: clamp(0.3 + (hookTerms.test(segment.text) ? 0.45 : 0)
        + (/[?!]/.test(segment.text) ? 0.15 : 0)),
      independence: clamp(0.75 - (/^(and|but|so|it|they|this)\b/i.test(text) ? 0.35 : 0)),
      endsSentence: /[.!?]$/.test(text)
    };
  });
  // Two-word payoff phrases can straddle one segment boundary, so each join is tested as well.
  const payoffFrom = nextMatches(facts.map(({ text }) => payoffTerms.test(text)));
  const payoffJoinFrom = nextMatches(facts.map(({ text }, index) =>
    index + 1 < facts.length && payoffTerms.test(`${text} ${facts[index + 1]!.text}`)
  ));
  const contrastFrom = nextMatches(facts.map(({ text }) => contrastTerms.test(text)));

  const proposals: WindowProposal[] = [];
  const signatures: number[] = [];
  const seenInWindow = new Int32Array(vocabulary.size).fill(-1);
  const bitmap = new Int32Array(SIGNATURE_WORDS);
  for (let start = 0; start < segments.length; start++) {
    let words = 0;
    let tokenCount = 0;
    bitmap.fill(0);
    for (let end = start; end < segments.length; end++) {
      const fact = facts[end]!;
      words += fact.words;
      for (const token of fact.tokens) {
        if (seenInWindow[token] === start) continue;
        seenInWindow[token] = start;
        tokenCount++;
        const bit = token % (SIGNATURE_WORDS * 32);
        bitmap[bit >> 5]! |= 1 << (bit & 31);
      }
      const duration = segments[end]!.endMs - segments[start]!.startMs;
      if (duration < CANDIDATE_MIN_DURATION_MS) {
        rejections.duration++;
        continue;
      }
      if (duration > CANDIDATE_MAX_DURATION_MS) {
        rejections.duration += segments.length - end;
        break;
      }
      eligibleWindowCount++;
      const wordsPerMinute = words / (duration / 1000) * 60;
      const hasPayoff = payoffFrom[start]! <= end || payoffJoinFrom[start]! < end;
      const scores = {
        hook: facts[start]!.hook,
        coherence: clamp(0.45 + (fact.endsSentence ? 0.3 : 0) + (end > start ? 0.15 : 0)),
        payoff: clamp(0.3 + (hasPayoff ? 0.45 : 0) + (contrastFrom[start]! <= end ? 0.15 : 0)),
        independence: facts[start]!.independence,
        delivery: clamp(1 - Math.abs(wordsPerMinute - 155) / 220),
        visualActivity: 0.5
      };
      const score = aggregateScore(scores);
      if (!passesQuality({ score, scores })) {
        rejections.quality++;
        continue;
      }
      proposals.push({
        start, end, scores, score, tokenCount,
        startMs: segments[start]!.startMs, endMs: segments[end]!.endMs,
        signature: signatures.length
      });
      for (const word of bitmap) signatures.push(word);
    }
  }

  const transcriptOf = ({ start, end }: WindowProposal) => normalizeWhitespace(
    facts.slice(start, end + 1).map(({ text }) => text).join(" ")
  );
  proposals.sort((a, b) => compareRanking(a, b)
    || lexicalCompare(transcriptOf(a).toLowerCase(), transcriptOf(b).toLowerCase()));

  const signatureWords = Int32Array.from(signatures);
  const tokensOf = ({ start, end }: WindowProposal) => {
    const tokens = new Set<number>();
    for (let index = start; index <= end; index++) {
      for (const token of facts[index]!.tokens) tokens.add(token);
    }
    return tokens;
  };
  const clusters: Array<{ representative: WindowProposal; tokens: Set<number>; members: WindowProposal[] }> = [];
  for (const proposal of proposals) {
    let proposalTokens: Set<number> | undefined;
    const cluster = clusters.find(({ representative, tokens }) => {
      if (intersectionRatio(representative, proposal) > 0.35) return true;
      if (!mayBeSemanticDuplicate(representative, proposal, signatureWords)) return false;
      proposalTokens ??= tokensOf(proposal);
      let intersection = 0;
      for (const token of tokens) if (proposalTokens.has(token)) intersection++;
      return tokenJaccard(tokens.size, proposalTokens.size, intersection) >= SEMANTIC_DUPLICATE_JACCARD;
    });
    if (cluster) cluster.members.push(proposal);
    else clusters.push({ representative: proposal, tokens: tokensOf(proposal), members: [proposal] });
  }

  for (const { representative, members } of clusters) {
    let temporalDuplicates = 0;
    for (let index = 1; index < members.length; index++) {
      if (intersectionRatio(representative, members[index]!) > 0.35) temporalDuplicates++;
    }
    rejections.overlap += temporalDuplicates;
    rejections.semanticDuplication += members.length - 1 - temporalDuplicates;
  }
  const candidates = clusters.slice(0, requestedCount).map(({ representative, members }) => ({
    ...candidateFromSegments(
      context, segments.slice(representative.start, representative.end + 1), representative.scores
    ),
    duplicateGroup: duplicateGroupFor(members.map((member) => ({ transcript: transcriptOf(member) })))
  }));
  return withDiagnostic(candidates, requestedCount, eligibleWindowCount, rejections);
}

/** For each index, the first matching index at or after it (or Infinity). */
function nextMatches(matches: boolean[]): number[] {
  const next = new Array<number>(matches.length);
  let upcoming = Number.POSITIVE_INFINITY;
  for (let index = matches.length - 1; index >= 0; index--) {
    if (matches[index]) upcoming = index;
    next[index] = upcoming;
  }
  return next;
}

/**
 * Upper-bounds token Jaccard from bitmaps: a bit set on only one side proves at least one token is
 * missing from the other, so a pair rejected here can never reach the duplicate threshold.
 */
function mayBeSemanticDuplicate(
  left: WindowProposal,
  right: WindowProposal,
  signatures: Int32Array
): boolean {
  let onlyLeft = 0;
  let onlyRight = 0;
  for (let word = 0; word < SIGNATURE_WORDS; word++) {
    const a = signatures[left.signature + word]!;
    const b = signatures[right.signature + word]!;
    onlyLeft += bitCount(a & ~b);
    onlyRight += bitCount(b & ~a);
    const shared = Math.min(left.tokenCount - onlyLeft, right.tokenCount - onlyRight);
    if (tokenJaccard(left.tokenCount, right.tokenCount, shared) < SEMANTIC_DUPLICATE_JACCARD) return false;
  }
  return true;
}

function tokenJaccard(leftSize: number, rightSize: number, intersection: number): number {
  const union = leftSize + rightSize - intersection;
  return union ? intersection / union : 0;
}

function bitCount(value: number): number {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return Math.imul((value + (value >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

function candidateFromSegments(
  context: CandidateGenerationContext | AnalysisCandidateGenerationContext,
  segments: TranscriptSegment[],
  scores: ClipCandidate["scores"],
  analysis?: {
    topic: string;
    reason: string;
    artifactId: string;
    provider: ProviderProvenance;
  }
): ClipCandidate {
  const text = normalizeWhitespace(segments.map((segment) => segment.text.trim()).join(" "));
  const first = segments[0]!.text.trim();
  const keywords = topKeywords(text);
  const now = new Date().toISOString();
  return {
    id: randomUUID(), episodeId: context.episodeId,
    startMs: segments[0]!.startMs, endMs: segments.at(-1)!.endMs,
    transcript: text,
    topic: analysis?.topic ?? (keywords.slice(0, 3).join(" · ") || "Untitled idea"),
    hook: first, reason: analysis?.reason ?? reasonFor(scores), score: aggregateScore(scores), scores,
    duplicateGroup: null,
    reviewStatus: "pending",
    generationProvenance: {
      artifactId: analysis?.artifactId ?? null,
      transcriptRevision: context.transcriptRevision,
      generationVersion: CANDIDATE_GENERATION_VERSION,
      provider: analysis?.provider ?? null
    },
    generationRunId: null,
    revision: 1,
    state: "active",
    createdAt: now,
    updatedAt: now
  };
}

function alignHighlight(
  segments: TranscriptSegment[],
  highlight: AnalysisHighlight
): TranscriptSegment[] | null {
  const first = segments.findIndex((segment) =>
    segment.endMs > highlight.startMs && segment.startMs < highlight.endMs
  );
  if (first === -1) return null;
  let last = -1;
  for (let index = first; index < segments.length; index++) {
    if (segments[index]!.startMs >= highlight.endMs) break;
    if (segments[index]!.endMs > highlight.startMs) last = index;
  }
  if (last === -1) return null;
  let left = first;
  let right = last;
  let duration = segments[right]!.endMs - segments[left]!.startMs;
  if (duration > CANDIDATE_MAX_DURATION_MS) return null;
  while (duration < CANDIDATE_MIN_DURATION_MS) {
    const earlier = left > 0 ? segments[left - 1]! : null;
    const later = right + 1 < segments.length ? segments[right + 1]! : null;
    if (!earlier && !later) return null;
    if (earlier && (!later || segmentDuration(earlier) <= segmentDuration(later))) left--;
    else right++;
    duration = segments[right]!.endMs - segments[left]!.startMs;
    if (duration > CANDIDATE_MAX_DURATION_MS) return null;
  }
  return segments.slice(left, right + 1);
}

function clusterProposals(proposals: ClipCandidate[]): number[][] {
  const clusters: number[][] = [];
  proposals.forEach((proposal, index) => {
    const cluster = clusters.find((candidateIndexes) => {
      const representative = proposals[candidateIndexes[0]!]!;
      return intersectionRatio(representative, proposal) > 0.35
        || jaccard(representative.transcript, proposal.transcript) >= SEMANTIC_DUPLICATE_JACCARD;
    });
    if (cluster) cluster.push(index);
    else clusters.push([index]);
  });
  return clusters;
}

function compareRanking(
  a: Pick<ClipCandidate, "score" | "scores" | "startMs" | "endMs">,
  b: Pick<ClipCandidate, "score" | "scores" | "startMs" | "endMs">
): number {
  if (a.score !== b.score) return b.score - a.score;
  for (const component of componentOrder) {
    if (a.scores[component] !== b.scores[component]) {
      return b.scores[component] - a.scores[component];
    }
  }
  return a.startMs - b.startMs || a.endMs - b.endMs;
}

export function compareCandidates(a: ClipCandidate, b: ClipCandidate): number {
  return compareRanking(a, b)
    || lexicalCompare(normalizedTranscript(a.transcript), normalizedTranscript(b.transcript))
    || lexicalCompare(a.id, b.id);
}

function aggregateScore(scores: ClipCandidate["scores"]): number {
  return clamp(componentOrder.reduce(
    (total, component) => total + scores[component] * componentWeights[component],
    0
  ));
}

function passesQuality(candidate: Pick<ClipCandidate, "score" | "scores">): boolean {
  return candidate.score >= CANDIDATE_SCORE_FLOOR
    && candidate.scores.coherence >= CANDIDATE_COHERENCE_FLOOR
    && candidate.scores.independence >= CANDIDATE_INDEPENDENCE_FLOOR;
}

function duplicateGroupFor(candidates: Array<Pick<ClipCandidate, "transcript">>): string {
  const content = [...new Set(candidates.map((candidate) =>
    normalizedTranscript(candidate.transcript)
  ))].sort().join("|");
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

function reasonFor(scores: ClipCandidate["scores"]): string {
  const labels = componentOrder.map((name) => [name, scores[name]] as const)
    .sort((a, b) => b[1] - a[1]).slice(0, 2).map(([name]) => name);
  return `Strong ${labels[0]} and ${labels[1]}; complete sentence-aligned idea.`;
}

function topKeywords(text: string): string[] {
  const stop = new Set(["that", "this", "with", "from", "have", "your", "about", "there", "what", "when", "they", "would", "could", "should"]);
  const counts = new Map<string, number>();
  for (const raw of text.toLowerCase().match(/[a-z]{4,}/g) ?? []) {
    if (!stop.has(raw)) counts.set(raw, (counts.get(raw) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([word]) => word);
}

function intersectionRatio(
  a: Pick<ClipCandidate, "startMs" | "endMs">,
  b: Pick<ClipCandidate, "startMs" | "endMs">
): number {
  const overlap = Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));
  return overlap / Math.min(a.endMs - a.startMs, b.endMs - b.startMs);
}

function jaccard(a: string, b: string): number {
  const left = new Set(normalizedTokens(a));
  const right = new Set(normalizedTokens(b));
  const intersection = [...left].filter((word) => right.has(word)).length;
  const union = new Set([...left, ...right]).size;
  return union ? intersection / union : 0;
}

export function candidatesConflict(
  left: Pick<ClipCandidate, "startMs" | "endMs" | "transcript">,
  right: Pick<ClipCandidate, "startMs" | "endMs" | "transcript">
): boolean {
  return intersectionRatio(left, right) > 0.35
    || jaccard(left.transcript, right.transcript) >= SEMANTIC_DUPLICATE_JACCARD;
}

function normalizedTokens(text: string): string[] {
  return normalizedTranscript(text).match(/[a-z0-9]+/g) ?? [];
}

function normalizedTranscript(text: string): string {
  return normalizeWhitespace(text).toLowerCase();
}

function normalizeWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function lexicalCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function segmentDuration(segment: TranscriptSegment): number {
  return segment.endMs - segment.startMs;
}

const clamp = (value: number) => Math.max(0, Math.min(1, value));
