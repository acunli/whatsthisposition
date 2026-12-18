/**
 * The lab's learned models.
 *
 * 1. The idea ranker (reason/ranker.ts): for every idea the reasoning engine finds on a sample's
 *    move, a label from the referee (did it come true, does its claim hold) and its features.
 *    A one-hidden-layer network is trained on the train split with early stopping on val, and
 *    compared on val with the hand-set weights (ROC AUC). Self-supervised: no hand labels.
 * 2. The reward model: the owner's choices between two cards of the same move (the feedback
 *    page) fit a Bradley–Terry model over the critic's dimensions, which becomes the reward the
 *    tuner optimises. Until there is enough feedback, the hand-set reward stays.
 */
import { other, type Color } from "../chess/types";
import { evalFor } from "../engine/score";
import { netCaptures } from "../reason/ideas";
import { RP } from "../reason/params";
import { ideaFeatures, type RankerModel } from "../reason/ranker";
import type { Idea, MoveReasoning } from "../reason/types";
import { buildVariation } from "../variation";
import { DEFAULT_REWARD, DIMS, parseGain, realized, type Dim, type RewardWeights } from "./critic";
import type { Sample, Split } from "./dataset";
import type { Explained } from "./generate";
import type { Referee } from "./referee";
import { rng } from "./tune";

const clamp = (n: number) => Math.max(-3000, Math.min(3000, n));
const mv = (e: Parameters<typeof evalFor>[0], c: Color) => clamp(evalFor(e, c));

export interface IdeaExample {
  id: string;
  split: Split;
  kind: string;
  weight: number;
  x: number[];
  y: number;
}

/** Was this idea the real thing? 1/0 from the referee, null when it can't be told. */
async function ideaLabel(i: Idea, s: Sample, uci: string, ref: Referee): Promise<number | null> {
  const m = s.cm.move;
  const me = m.color;
  const after = await ref.after(m.fenBefore, [uci]);
  if (!after) return null;
  const moves = buildVariation(m.fenBefore, after.pv, 12).moves;
  const r = realized(i, moves.slice(1), me);
  if (r !== null) return r ? 1 : 0;
  if (i.kind === "material" || i.kind === "fork" || (i.kind === "restrict" && i.phrase.startsWith("traps"))) {
    const claimed = parseGain(i.phrase) ?? 1;
    const got = netCaptures(m.fenBefore, after.pv, me, 12, 4).swing;
    return got >= Math.max(1, claimed - 1) ? 1 : 0;
  }
  if ((i.kind === "threat" || i.kind === "parry") && i.line) {
    const t = i.line.pv[0];
    if (i.kind === "threat") {
      const th = await ref.after(i.line.fen, [t]);
      if (!th?.line || !after.line) return null;
      const gain = mv(th.line.eval, me) - mv(after.line.eval, me);
      return gain >= 100 || netCaptures(i.line.fen, th.pv, me, 10, 4).swing >= 1 ? 1 : 0;
    }
    if (!buildVariation(m.fenAfter, [t], 1).moves.length) return 1;
    const forced = await ref.forced(m.fenAfter, t);
    if (!forced) return null;
    return netCaptures(m.fenAfter, forced.pv, other(me), 10, 4).swing >= 1 ? 0 : 1;
  }
  return null;
}

export async function ideaExamples(s: Sample, e: Explained, ref: Referee): Promise<IdeaExample[]> {
  const out: IdeaExample[] = [];
  const cm = s.cm;
  const add = async (r: MoveReasoning | null, uci: string, evalAfter: number, nearBest: boolean) => {
    if (!r) return;
    const first = buildVariation(cm.move.fenBefore, [uci], 1).moves[0];
    if (!first) return;
    const ideas = r.ideas.filter((i) => i.tone !== "danger");
    for (let k = 0; k < ideas.length; k++) {
      const y = await ideaLabel(ideas[k], s, uci, ref);
      if (y === null) continue;
      out.push({ id: s.id, split: s.split, kind: ideas[k].kind, weight: ideas[k].weight, x: ideaFeatures(ideas[k], k, ideas.length, { move: first, evalAfter, nearBest }), y });
    }
  };
  const me = cm.move.color;
  const evalAfter = mv(cm.evalAfter, me);
  const nearBest = !cm.bestLine || cm.bestUci === cm.move.uci || evalAfter >= mv(cm.bestLine.eval, me) - RP.nearBest;
  await add(e.reasoning.played, cm.move.uci, evalAfter, nearBest);
  if (cm.bestUci && cm.bestLine && cm.bestUci !== cm.move.uci) await add(e.reasoning.better, cm.bestUci, mv(cm.bestLine.eval, me), true);
  return out;
}

// ---- A small network, trained with Adam ------------------------------------------------------

export function auc(scores: number[], ys: number[]): number {
  const idx = scores.map((s, i) => [s, ys[i]] as const).sort((a, b) => a[0] - b[0]);
  let rank = 0;
  let sumPos = 0;
  let pos = 0;
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j < idx.length && idx[j][0] === idx[i][0]) j++;
    const r = (rank + 1 + rank + (j - i)) / 2;
    for (let k = i; k < j; k++) if (idx[k][1]) {
      sumPos += r;
      pos++;
    }
    rank += j - i;
    i = j;
  }
  const neg = idx.length - pos;
  return pos && neg ? (sumPos - (pos * (pos + 1)) / 2) / (pos * neg) : 0.5;
}

export function trainRanker(train: IdeaExample[], val: IdeaExample[], hidden = 16, opts: { steps?: number; lr?: number; l2?: number; seed?: number } = {}): { model: RankerModel; metrics: Record<string, number> } {
  const d = train[0].x.length;
  const mean = Array(d).fill(0);
  const std = Array(d).fill(0);
  for (const e of train) e.x.forEach((v, j) => (mean[j] += v / train.length));
  for (const e of train) e.x.forEach((v, j) => (std[j] += (v - mean[j]) ** 2 / train.length));
  for (let j = 0; j < d; j++) std[j] = Math.sqrt(std[j]) || 1;
  const norm = (x: number[]) => x.map((v, j) => (v - mean[j]) / std[j]);
  const X = train.map((e) => norm(e.x));
  const Y = train.map((e) => e.y);
  const XV = val.map((e) => norm(e.x));
  const YV = val.map((e) => e.y);
  const r = rng(opts.seed ?? 1);
  const P = { w1: Array.from({ length: hidden * d }, () => r.normal() * Math.sqrt(1 / d)), b1: Array(hidden).fill(0), w2: Array.from({ length: hidden }, () => r.normal() * Math.sqrt(1 / hidden)), b2: [0] };
  const M = Object.fromEntries(Object.entries(P).map(([k, v]) => [k, v.map(() => 0)])) as typeof P;
  const V = Object.fromEntries(Object.entries(P).map(([k, v]) => [k, v.map(() => 0)])) as typeof P;
  const lr = opts.lr ?? 0.01;
  const l2 = opts.l2 ?? 1e-3;
  const forward = (x: number[]) => {
    const h = Array(hidden);
    let o = P.b2[0];
    for (let k = 0; k < hidden; k++) {
      let a = P.b1[k];
      for (let j = 0; j < d; j++) a += P.w1[k * d + j] * x[j];
      h[k] = Math.tanh(a);
      o += P.w2[k] * h[k];
    }
    return { h, p: 1 / (1 + Math.exp(-o)) };
  };
  const loss = (XS: number[][], YS: number[]) => XS.reduce((s, x, i) => {
    const p = Math.min(1 - 1e-7, Math.max(1e-7, forward(x).p));
    return s - (YS[i] ? Math.log(p) : Math.log(1 - p));
  }, 0) / Math.max(1, XS.length);
  let best = { loss: Infinity, P: JSON.parse(JSON.stringify(P)) as typeof P, step: 0 };
  const steps = opts.steps ?? 1500;
  for (let t = 1; t <= steps; t++) {
    const G = Object.fromEntries(Object.entries(P).map(([k, v]) => [k, v.map(() => 0)])) as typeof P;
    for (let i = 0; i < X.length; i++) {
      const { h, p } = forward(X[i]);
      const g = (p - Y[i]) / X.length;
      G.b2[0] += g;
      for (let k = 0; k < hidden; k++) {
        G.w2[k] += g * h[k];
        const gh = g * P.w2[k] * (1 - h[k] * h[k]);
        G.b1[k] += gh;
        for (let j = 0; j < d; j++) G.w1[k * d + j] += gh * X[i][j];
      }
    }
    for (const k of Object.keys(P) as (keyof typeof P)[]) {
      const p = P[k];
      for (let i = 0; i < p.length; i++) {
        const g = G[k][i] + (k === "w1" || k === "w2" ? l2 * p[i] : 0);
        M[k][i] = 0.9 * M[k][i] + 0.1 * g;
        V[k][i] = 0.999 * V[k][i] + 0.001 * g * g;
        p[i] -= (lr * (M[k][i] / (1 - 0.9 ** t))) / (Math.sqrt(V[k][i] / (1 - 0.999 ** t)) + 1e-8);
      }
    }
    if (t % 25 === 0) {
      const vl = loss(XV, YV);
      if (vl < best.loss) best = { loss: vl, P: JSON.parse(JSON.stringify(P)), step: t };
      else if (t - best.step > 300) break;
    }
  }
  Object.assign(P, best.P);
  const model: RankerModel = { version: 1, inputs: d, hidden, w1: P.w1, b1: P.b1, w2: P.w2, b2: P.b2[0], mean, std };
  const pv = XV.map((x) => forward(x).p);
  const metrics = {
    trainN: train.length,
    valN: val.length,
    valPositiveRate: YV.reduce((a, b) => a + b, 0) / Math.max(1, YV.length),
    valLoss: best.loss,
    valAuc: auc(pv, YV),
    valAucHandWeights: auc(val.map((e) => e.weight), YV),
    bestStep: best.step,
  };
  model.metrics = metrics;
  return { model, metrics };
}

// ---- The reward model from the owner's choices --------------------------------------------------

export interface Preference {
  sample: string;
  /** The critic's view of each card: dimension values (null = not applicable) and false claims. */
  a: { dims: Record<Dim, number | null>; falseClaims: number };
  b: { dims: Record<Dim, number | null>; falseClaims: number };
  choice: "a" | "b" | "tie" | "both-bad";
  tags?: string[];
  note?: string;
  ts: string;
}

const featureOf = (g: Preference["a"]) => [...DIMS.map((d) => g.dims[d] ?? 0.7), g.falseClaims];

/**
 * Bradley–Terry: P(a preferred) = σ(β·(f(a) − f(b))), fitted by gradient descent with an L2 pull
 * towards the hand-set reward. Returns the reward to use and its fit, or null with too little data.
 */
export function fitReward(prefs: Preference[], min = 25): { reward: RewardWeights; agreeDefault: number; agreeFitted: number; n: number } | null {
  const rows = prefs.filter((p) => p.choice === "a" || p.choice === "b");
  if (rows.length < min) return null;
  const prior = [...DIMS.map((d) => (DEFAULT_REWARD.dims[d] * 100) / 10), -DEFAULT_REWARD.falsePenalty / 10];
  const beta = [...prior];
  const X = rows.map((p) => featureOf(p.a).map((v, j) => v - featureOf(p.b)[j]));
  const Y = rows.map((p) => (p.choice === "a" ? 1 : 0));
  for (let t = 0; t < 3000; t++) {
    const g = beta.map(() => 0);
    X.forEach((x, i) => {
      const z = x.reduce((s, v, j) => s + v * beta[j], 0);
      const p = 1 / (1 + Math.exp(-z));
      x.forEach((v, j) => (g[j] += ((p - Y[i]) * v) / X.length));
    });
    beta.forEach((b, j) => (beta[j] -= 0.5 * (g[j] + 0.05 * (b - prior[j]))));
  }
  const agree = (bs: number[]) => X.filter((x, i) => (x.reduce((s, v, j) => s + v * bs[j], 0) > 0 ? 1 : 0) === Y[i]).length / X.length;
  const pos = DIMS.map((_, j) => Math.max(0.01, beta[j]));
  const tot = pos.reduce((a, b) => a + b, 0);
  const reward: RewardWeights = {
    dims: Object.fromEntries(DIMS.map((d, j) => [d, pos[j] / tot])) as Record<Dim, number>,
    falsePenalty: Math.max(0, (-beta[DIMS.length] / tot) * 100),
  };
  return { reward, agreeDefault: agree(prior), agreeFitted: agree(beta), n: rows.length };
}
