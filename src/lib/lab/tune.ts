/**
 * Parameter search for the reasoning engine: a (1+λ) evolution strategy over the weights and
 * thresholds in reason/params.ts, scored by the critic.
 *
 * Guard rails, because a search like this will happily overfit or game its judge:
 *  - candidates are compared with the incumbent on the same cards (paired), on a minibatch of
 *    the train split, and must win by more than the noise (a paired t-statistic);
 *  - a candidate never adds false claims;
 *  - the champion only changes when the train winner also wins on the val split, which the
 *    search never trains on; the test split is only read by `score`, for the report;
 *  - weights move in log space within ×0.25…×4 of the site's values, thresholds within bounds.
 * It stops when nothing has improved for `patience` generations: as good as the critic can tell.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { DEFAULT_REASON_PARAMS, setReasonParams, type ParamName, type ReasonParams } from "../reason/params";
import type { RewardWeights } from "./critic";
import type { Sample } from "./dataset";
import { hash } from "./store";

/** Thresholds (not weights): searched linearly within these bounds. */
const BOUNDS: Partial<Record<ParamName, [number, number]>> = {
  quietThreshold: [2, 14],
  nearBest: [20, 150],
  parryTolerance: [20, 150],
  altGap: [20, 150],
  aboutAsGood: [-120, -10],
  headlineSecondRatio: [0.2, 0.9],
  threatMinSize: [80, 300],
  threatCheckSize: [150, 600],
  threatBackPerPoint: [30, 110],
  lineMaterialPlies: [4, 14],
  lineBackPerPoint: [20, 100],
  listDangerMin: [2, 14],
  wrongDangerMin: [2, 14],
  intentMin: [4, 24],
  threatScale: [10, 60],
  parryScale: [10, 60],
  rankerBlend: [0, 1],
};

export function clampParams(p: ReasonParams): ReasonParams {
  const out = { ...p };
  for (const k of Object.keys(DEFAULT_REASON_PARAMS) as ParamName[]) {
    const d = DEFAULT_REASON_PARAMS[k];
    const b = BOUNDS[k];
    out[k] = b ? Math.max(b[0], Math.min(b[1], out[k])) : Math.max(d / 4, Math.min(d * 4, out[k]));
    out[k] = Math.round(out[k] * 100) / 100;
  }
  return out;
}

/** A small deterministic PRNG (mulberry32), so a run can be replayed. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => Math.sqrt(-2 * Math.log(next() + 1e-12)) * Math.cos(2 * Math.PI * next());
  return { next, normal };
}

export function mutate(p: ReasonParams, r: ReturnType<typeof rng>, sigma: number, k: number): ReasonParams {
  const names = Object.keys(DEFAULT_REASON_PARAMS) as ParamName[];
  const out = { ...p };
  for (let j = 0; j < k; j++) {
    const n = names[Math.floor(r.next() * names.length)];
    const b = BOUNDS[n];
    out[n] = b ? out[n] + r.normal() * sigma * (b[1] - b[0]) * 0.3 : out[n] * Math.exp(r.normal() * sigma);
  }
  return clampParams(out);
}

export interface Evaluated {
  scores: Map<string, number>;
  falseClaims: number;
  mean: number;
}

/** Paired comparison: mean difference of b over a on shared cards, and its t-statistic. */
export function paired(a: Evaluated, b: Evaluated): { diff: number; t: number; n: number } {
  const d: number[] = [];
  for (const [id, x] of a.scores) {
    const y = b.scores.get(id);
    if (y !== undefined) d.push(y - x);
  }
  const n = d.length;
  if (!n) return { diff: 0, t: 0, n };
  const mean = d.reduce((s, x) => s + x, 0) / n;
  const v = d.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, n - 1);
  const se = Math.sqrt(v / n) || 1e-9;
  return { diff: mean, t: mean / se, n };
}

export type Evaluate = (params: ReasonParams, samples: Sample[], w: RewardWeights) => Promise<Evaluated>;

export interface TuneOptions {
  train: Sample[];
  val: Sample[];
  evaluate: Evaluate;
  reward: RewardWeights;
  start?: ReasonParams;
  generations: number;
  lambda?: number;
  batch?: number;
  patience?: number;
  seed?: number;
  /** Paired t-statistic a winner must reach on train, then on val. */
  tTrain?: number;
  tVal?: number;
  outDir: string;
  log: (...a: unknown[]) => void;
  stop?: () => boolean;
}

export interface TuneResult {
  champion: ReasonParams;
  improved: boolean;
  generations: number;
  converged: boolean;
  history: { gen: number; trainDiff: number; trainT: number; valDiff?: number; valT?: number; accepted: boolean; changed: string[] }[];
}

export const changedParams = (p: ReasonParams, base: ReasonParams = DEFAULT_REASON_PARAMS) =>
  (Object.keys(base) as ParamName[]).filter((k) => Math.abs(p[k] - base[k]) > 1e-9).map((k) => `${k} ${base[k]}→${p[k]}`);

export async function tune(o: TuneOptions): Promise<TuneResult> {
  const r = rng(o.seed ?? Date.now() % 1e9);
  const lambda = o.lambda ?? 6;
  const patience = o.patience ?? 12;
  let champion = clampParams(o.start ?? { ...DEFAULT_REASON_PARAMS });
  let sigma = 0.35;
  let stale = 0;
  const history: TuneResult["history"] = [];
  let valChampion = await o.evaluate(champion, o.val, o.reward);
  o.log(`val baseline ${valChampion.mean.toFixed(2)} (false ${valChampion.falseClaims}) on ${o.val.length} cards`);
  mkdirSync(o.outDir, { recursive: true });
  let gen = 0;
  for (; gen < o.generations && stale < patience && !o.stop?.(); gen++) {
    // A fresh minibatch per generation, the same for every candidate (paired).
    const batch = [...o.train].sort((a, b) => (hash(a.id, gen) < hash(b.id, gen) ? -1 : 1)).slice(0, o.batch ?? 400);
    const base = await o.evaluate(champion, batch, o.reward);
    let best: { p: ReasonParams; e: Evaluated; diff: number; t: number } | null = null;
    for (let j = 0; j < lambda; j++) {
      const p = mutate(champion, r, sigma, 1 + Math.floor(r.next() * 6));
      const e = await o.evaluate(p, batch, o.reward);
      const c = paired(base, e);
      if (e.falseClaims > base.falseClaims) continue;
      if (!best || c.diff > best.diff) best = { p, e, diff: c.diff, t: c.t };
    }
    const entry: TuneResult["history"][number] = { gen, trainDiff: best?.diff ?? 0, trainT: best?.t ?? 0, accepted: false, changed: best ? changedParams(best.p, champion) : [] };
    if (best && best.diff > 0 && best.t >= (o.tTrain ?? 2)) {
      const v = await o.evaluate(best.p, o.val, o.reward);
      const c = paired(valChampion, v);
      entry.valDiff = c.diff;
      entry.valT = c.t;
      if (c.diff > 0 && c.t >= (o.tVal ?? 1.5) && v.falseClaims <= valChampion.falseClaims) {
        champion = best.p;
        valChampion = v;
        entry.accepted = true;
        stale = 0;
        sigma = Math.min(0.6, sigma * 1.2);
        writeFileSync(`${o.outDir}/champion.json`, JSON.stringify(champion, null, 2));
      } else {
        stale++;
        sigma = Math.max(0.08, sigma * 0.85);
      }
    } else {
      stale++;
      sigma = Math.max(0.08, sigma * 0.85);
    }
    history.push(entry);
    o.log(
      `gen ${gen}: train ${entry.trainDiff >= 0 ? "+" : ""}${entry.trainDiff.toFixed(2)} (t ${entry.trainT.toFixed(1)})${entry.valDiff !== undefined ? `, val ${entry.valDiff >= 0 ? "+" : ""}${entry.valDiff.toFixed(2)} (t ${entry.valT!.toFixed(1)})` : ""} ${entry.accepted ? "ACCEPTED " + entry.changed.join(", ") : ""} · val champion ${valChampion.mean.toFixed(2)} · σ ${sigma.toFixed(2)} · stale ${stale}`,
    );
    writeFileSync(`${o.outDir}/history.json`, JSON.stringify(history, null, 2));
  }
  setReasonParams(champion);
  return { champion, improved: changedParams(champion).length > 0, generations: gen, converged: stale >= patience, history };
}
