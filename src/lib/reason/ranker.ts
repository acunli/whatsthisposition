/**
 * A learned re-ranking of a move's ideas: a small neural network (one hidden layer) that
 * predicts whether an idea is the real point of the move, i.e. whether it comes true in a
 * stronger engine's line and its concrete claims hold. It is trained by the explanation lab
 * (src/lib/lab/train.ts) on positions from real games, labelled by the referee engine, never on
 * hand-picked positions. Off unless a model is set and `RP.rankerBlend` > 0; the hand-set
 * weights stay the backbone (blend 0 = the site's current behaviour).
 */
import { placementFromFen } from "../chess/fen";
import { PIECE_VALUE } from "../chess/types";
import type { VariationMove } from "../variation";
import { RP } from "./params";
import type { Idea, IdeaKind } from "./types";

export const IDEA_KINDS: IdeaKind[] = [
  "mate", "material", "threat", "parry", "fork", "pin", "skewer", "attack", "king-attack", "line", "battery", "seventh", "outpost", "centre", "activate",
  "restrict", "trade", "defender", "pawn-break", "passed", "structure", "space", "castle", "king-safety", "luft", "development", "defence", "prepare",
  "promotion", "check", "concession",
];
const PIECES = ["p", "n", "b", "r", "q", "k"];

export interface IdeaContextFeatures {
  move: VariationMove;
  /** Mover-relative eval after the move (cp). */
  evalAfter: number;
  nearBest: boolean;
}

/** The feature vector of one idea among a move's ideas (sorted by weight, `rank` 0 first). */
export function ideaFeatures(i: Idea, rank: number, n: number, c: IdeaContextFeatures): number[] {
  const f: number[] = IDEA_KINDS.map((k) => (k === i.kind ? 1 : 0));
  f.push(i.evidence === "engine" ? 1 : 0, i.tone === "opportunity" ? 1 : 0, i.tone === "info" ? 1 : 0, i.tone === "danger" ? 1 : 0);
  f.push(Math.log1p(Math.max(0, i.weight)) / 5, i.line ? 1 : 0);
  for (const p of PIECES) f.push(c.move.piece === p ? 1 : 0);
  f.push(c.move.captured ? 1 : 0, c.move.isCheck ? 1 : 0, c.move.isCastle ? 1 : 0, c.move.promotion ? 1 : 0);
  f.push(Math.min(1.5, Number(c.move.fenBefore.split(" ")[5] ?? 1) / 40));
  const pl = placementFromFen(c.move.fenAfter);
  let mat = 0;
  for (const x of Object.values(pl)) if (x && x.type !== "k") mat += PIECE_VALUE[x.type as keyof typeof PIECE_VALUE];
  f.push(mat / 78, Math.tanh(c.evalAfter / 300), c.nearBest ? 1 : 0, rank / Math.max(1, n), Math.min(1, n / 10));
  return f;
}

export interface RankerModel {
  version: number;
  inputs: number;
  hidden: number;
  /** hidden × inputs, row-major */
  w1: number[];
  b1: number[];
  w2: number[];
  b2: number;
  /** Feature standardisation. */
  mean: number[];
  std: number[];
  /** Held-out metrics when it was trained (for the record). */
  metrics?: Record<string, number>;
}

export function predict(m: RankerModel, x: number[]): number {
  let out = m.b2;
  for (let h = 0; h < m.hidden; h++) {
    let a = m.b1[h];
    for (let j = 0; j < m.inputs; j++) a += m.w1[h * m.inputs + j] * ((x[j] - m.mean[j]) / m.std[j]);
    out += m.w2[h] * Math.tanh(a);
  }
  return 1 / (1 + Math.exp(-out));
}

let MODEL: RankerModel | null = null;

export function setRanker(m: RankerModel | null) {
  MODEL = m;
}

/** Re-orders ideas by weight × (1 − β + 2β·p), p the model's belief that the idea is the point. */
export function rerank(ideas: Idea[], c: IdeaContextFeatures): Idea[] {
  const beta = RP.rankerBlend;
  if (!MODEL || beta <= 0 || ideas.length < 2) return ideas;
  const n = ideas.length;
  const scored = ideas.map((i, rank) => ({ i, key: i.weight * (1 - beta + 2 * beta * predict(MODEL!, ideaFeatures(i, rank, n, c))) }));
  return scored.sort((a, b) => b.key - a.key).map((x) => x.i);
}
