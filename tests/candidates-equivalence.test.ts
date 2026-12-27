import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CANDIDATE_COHERENCE_FLOOR,
  CANDIDATE_INDEPENDENCE_FLOOR,
  CANDIDATE_MAX_DURATION_MS,
  CANDIDATE_MIN_DURATION_MS,
  CANDIDATE_SCORE_FLOOR,
  candidatesConflict,
  compareCandidates,
  generateCandidates
} from "../src/core/candidates";
import type { ClipCandidate, TranscriptSegment } from "../src/shared/domain";

type Window = Pick<ClipCandidate, "id" | "startMs" | "endMs" | "transcript" | "score" | "scores">;

const clamp = (value: number) => Math.max(0, Math.min(1, value));
const collapse = (text: string) => text.trim().replace(/\s+/g, " ");

/** Straightforward form of the documented rules: build, score, and compare every window's full text. */
function referenceSelection(segments: TranscriptSegment[], count: number) {
  const rejections = { duration: 0, quality: 0, overlap: 0, semanticDuplication: 0 };
  let eligibleWindowCount = 0;
  const windows: Window[] = [];
  for (let start = 0; start < segments.length; start++) {
    for (let end = start; end < segments.length; end++) {
      const selected = segments.slice(start, end + 1);
      const first = selected[0]!;
      const last = selected.at(-1)!;
      const duration = last.endMs - first.startMs;
      if (duration < CANDIDATE_MIN_DURATION_MS) {
        rejections.duration++;
        continue;
      }
      if (duration > CANDIDATE_MAX_DURATION_MS) {
        rejections.duration += segments.length - end;
        break;
      }
      eligibleWindowCount++;
      const text = selected.map((segment) => segment.text.trim()).join(" ");
      const wordsPerMinute = text.split(/\s+/).filter(Boolean).length / (duration / 1000) * 60;
      const scores = {
        hook: clamp(0.3
          + (/\b(here'?s|why|how|secret|mistake|never|always|most|best|worst|imagine|surprising|truth)\b/i.test(first.text) ? 0.45 : 0)
          + (/[?!]/.test(first.text) ? 0.15 : 0)),
        coherence: clamp(0.45 + (/[.!?]$/.test(last.text.trim()) ? 0.3 : 0) + (selected.length >= 2 ? 0.15 : 0)),
        payoff: clamp(0.3
          + (/\b(therefore|so that|the result|which means|because|finally|lesson|takeaway)\b/i.test(text) ? 0.45 : 0)
          + (/\b(but|instead|actually)\b/i.test(text) ? 0.15 : 0)),
        independence: clamp(0.75 - (/^(and|but|so|it|they|this)\b/i.test(first.text.trim()) ? 0.35 : 0)),
        delivery: clamp(1 - Math.abs(wordsPerMinute - 155) / 220),
        visualActivity: 0.5
      };
      const score = clamp(0 + scores.hook * 0.25 + scores.coherence * 0.20 + scores.payoff * 0.20
        + scores.independence * 0.20 + scores.delivery * 0.10 + scores.visualActivity * 0.05);
      if (score < CANDIDATE_SCORE_FLOOR || scores.coherence < CANDIDATE_COHERENCE_FLOOR
        || scores.independence < CANDIDATE_INDEPENDENCE_FLOOR) {
        rejections.quality++;
        continue;
      }
      windows.push({
        id: "", startMs: first.startMs, endMs: last.endMs, transcript: collapse(text), score, scores
      });
    }
  }
  windows.sort((a, b) => compareCandidates(a as ClipCandidate, b as ClipCandidate));

  const clusters: Window[][] = [];
  for (const window of windows) {
    const cluster = clusters.find(([representative]) => candidatesConflict(representative!, window));
    if (cluster) cluster.push(window);
    else clusters.push([window]);
  }
  for (const [representative, ...duplicates] of clusters) {
    for (const duplicate of duplicates) {
      const overlap = Math.max(0, Math.min(representative!.endMs, duplicate.endMs)
        - Math.max(representative!.startMs, duplicate.startMs));
      const shorter = Math.min(representative!.endMs - representative!.startMs,
        duplicate.endMs - duplicate.startMs);
      if (overlap / shorter > 0.35) rejections.overlap++;
      else rejections.semanticDuplication++;
    }
  }
  const candidates = clusters.slice(0, count).map((members) => {
    const { id: _id, ...representative } = members[0]!;
    const content = [...new Set(members.map(({ transcript }) => transcript.toLowerCase()))].sort().join("|");
    return {
      ...representative,
      duplicateGroup: createHash("sha256").update(content).digest("hex").slice(0, 16)
    };
  });
  return { candidates, eligibleWindowCount, rejections };
}

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = state + 0x6D2B79F5 | 0;
    let value = Math.imul(state ^ state >>> 15, 1 | state);
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

const phrases = [
  "so", "so that", "that", "the", "result", "the result", "which", "means", "because", "but", "And", "It",
  "Why", "how", "don't", "10x", "İstanbul", "naïve", "", "  ", "a\tb", "x  y", "lesson.", "takeaway!"
];

function transcript(durationMs: number, seed: number, meanSegmentMs = 4_000): TranscriptSegment[] {
  const next = random(seed);
  const segments: TranscriptSegment[] = [];
  let cursor = 0;
  while (cursor < durationMs) {
    const length = Math.round(meanSegmentMs * (0.5 + next()));
    const words = Array.from({ length: Math.max(2, Math.round(length / 385)) },
      () => next() < 0.12 ? phrases[Math.floor(next() * phrases.length)]! : `word${Math.floor(next() ** 4 * 4_000)}`);
    segments.push({
      id: `segment-${segments.length}`, startMs: cursor, endMs: cursor + length,
      text: words.join(" ") + ["." , "?", ",", ""][Math.floor(next() * 4)]!,
      words: [], speaker: null, confidence: 0.95
    });
    cursor += length + Math.round(next() * 200);
  }
  return segments;
}

/** Appends a near-identical later copy, as in a repeated sponsor read. */
function withRepeat(segments: TranscriptSegment[]): TranscriptSegment[] {
  const offset = segments.at(-1)!.endMs + 500;
  return [...segments, ...segments.map((segment, index) => ({
    ...segment, id: `${segment.id}-again`, startMs: segment.startMs + offset, endMs: segment.endMs + offset,
    text: index % 25 === 7 ? `${segment.text} extra` : segment.text
  }))];
}

function selection(segments: TranscriptSegment[], count: number) {
  const { candidates, diagnostic } = generateCandidates({
    episodeId: "episode", transcriptRevision: 1, segments, count
  });
  return {
    diagnostic,
    candidates: candidates.map(({ startMs, endMs, transcript: text, score, scores, duplicateGroup }) =>
      ({ startMs, endMs, transcript: text, score, scores, duplicateGroup }))
  };
}

describe("heuristic candidate selection", () => {
  it("matches full pairwise comparison of every window", () => {
    let insufficient = 0;
    let semanticDuplicates = 0;
    for (let seed = 1; seed <= 60; seed++) {
      let segments = transcript(90_000 + seed % 7 * 45_000, seed, 3_000 + seed % 5 * 2_500);
      if (seed % 3 === 0) segments = withRepeat(segments);
      const count = 5 + seed % 6;
      const expected = referenceSelection(segments, count);
      const actual = selection(segments, count);
      expect(actual.candidates, `seed ${seed}`).toEqual(expected.candidates);
      semanticDuplicates += expected.rejections.semanticDuplication;
      if (!actual.diagnostic.sufficient) {
        insufficient++;
        expect(actual.diagnostic, `seed ${seed}`).toMatchObject({
          eligibleWindowCount: expected.eligibleWindowCount, rejectionCounts: expected.rejections
        });
      }
    }
    // Guards against a generator change that stops exercising the interesting branches.
    expect(insufficient).toBeGreaterThan(0);
    expect(semanticDuplicates).toBeGreaterThan(0);
  });

  it("handles a two-hour transcript within the test timeout", () => {
    expect(selection(transcript(7_200_000, 1), 8).diagnostic.sufficient).toBe(true);
  });
});
