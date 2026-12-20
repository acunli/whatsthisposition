/**
 * The explanation lab's command line (run through scripts/lab/run.mjs, which bundles this file):
 *
 *   build   review games and pick the moves to explain (resumable)
 *   score   explain every sample with the current code, grade it, write a report
 *   tune    search the reasoning parameters on train, accept only what also wins on val
 *   fit     train the learned models (idea ranker, reward weights from feedback)
 *   serve   the local feedback page (pairwise preferences, issue tags)
 *   loop    all of it, again and again, until nothing improves any more
 *
 * See scripts/lab/README.md.
 */
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import type { EngineLine } from "../engine/client";
import { DEFAULT_REWARD, DIMS, grade, type Grade, type RewardWeights } from "./critic";
import { loadGames, reviewGame, type Sample, type Split } from "./dataset";
import { cachedSearcher, enginePool, type CacheStats } from "./engine";
import { explainSample } from "./generate";
import { Referee } from "./referee";
import { appendJsonl, JsonlStore } from "./store";

export const LAB = process.env.LAB_DIR ?? "scripts/eval/out/lab";
const arg = (name: string, def?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const flagOn = (name: string) => process.argv.includes(`--${name}`);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

export async function mapLimit<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>, stop?: () => boolean): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length && !stop?.()) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

export interface Lab {
  samples: JsonlStore<Sample[]>;
  gen: JsonlStore<EngineLine[]>;
  ref: JsonlStore<EngineLine[]>;
  pool: ReturnType<typeof enginePool> | null;
  genStats: CacheStats;
  refStats: CacheStats;
  close(): void;
}

let pool: ReturnType<typeof enginePool> | null = null;
export function openLab(offline = flagOn("offline")): Lab {
  const lite = (process.env.LAB_LITE_CACHES ?? "scripts/eval/out/miss-cache-0.jsonl,scripts/eval/out/miss-cache-1.jsonl,scripts/eval/out/miss-cache-2.jsonl,scripts/eval/out/miss-cache-3.jsonl,scripts/eval/out/miss-cache-4.jsonl,scripts/eval/out/miss-cache-5.jsonl,scripts/eval/out/miss-cache-6.jsonl,scripts/eval/out/miss-cache-7.jsonl").split(",").filter(Boolean);
  const lab: Lab = {
    samples: new JsonlStore<Sample[]>(`${LAB}/samples.jsonl`),
    gen: new JsonlStore<EngineLine[]>(`${LAB}/gen-cache.jsonl`, lite),
    ref: new JsonlStore<EngineLine[]>(`${LAB}/ref-cache.jsonl`),
    pool: null,
    genStats: { hits: 0, misses: 0 },
    refStats: { hits: 0, misses: 0 },
    close: () => pool?.close(),
  };
  if (!offline) {
    pool ??= enginePool(Number(process.env.LAB_POOL ?? 4));
    lab.pool = pool;
  }
  return lab;
}

export function allSamples(lab: Lab, split?: Split | "all"): Sample[] {
  return lab.samples
    .values()
    .flat()
    .filter((s) => !split || split === "all" || s.split === split)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

async function build() {
  const files = (arg("games") ?? "scripts/eval/out/ay7u-oct.json,scripts/eval/out/ay7u-nov.json").split(",");
  const n = Number(arg("n", "60"));
  const budget = Date.now() + Number(arg("budget", "540")) * 1000;
  const lab = openLab();
  const games = loadGames(files).filter((g) => !lab.samples.has(g.id)).slice(0, n);
  log(`${games.length} games to review (${lab.samples.size} done), pool ${lab.pool!.searchers.length}`);
  const gen = cachedSearcher(lab.pool!.search, lab.gen, lab.genStats);
  // Each game uses the whole pool for its positions; two games at a time keep every engine busy.
  let done = 0;
  await mapLimit(
    games,
    2,
    async (g) => {
      const t0 = Date.now();
      try {
        const samples = await reviewGame(g, Array.from({ length: lab.pool!.searchers.length }, () => gen));
        lab.samples.set(g.id, samples);
        log(`reviewed ${++done}/${games.length} ${g.id} → ${samples.length} samples in ${((Date.now() - t0) / 1000).toFixed(0)} s (cache ${lab.genStats.hits}/${lab.genStats.misses})`);
      } catch (e) {
        log(`failed ${g.id}: ${(e as Error).message}`);
      }
    },
    () => Date.now() > budget,
  );
  log(`samples: ${allSamples(lab).length} in ${lab.samples.size} games`);
  lab.close();
}

export interface Scored {
  grades: Grade[];
  failed: string[];
}

/** Explains and grades the samples with the code as it is now (or with parameters set by the caller). */
export async function scoreSamples(lab: Lab, samples: Sample[], w: RewardWeights = DEFAULT_REWARD, concurrency = 8, keep?: (s: Sample, card: string[]) => void): Promise<Scored> {
  const offline = !lab.pool;
  const gen = cachedSearcher(lab.pool?.search ?? null, lab.gen, lab.genStats, offline);
  const ref = new Referee(cachedSearcher(lab.pool?.search ?? null, lab.ref, lab.refStats, offline));
  const failed: string[] = [];
  const grades = (
    await mapLimit(samples, concurrency, async (s) => {
      try {
        const e = await explainSample(s, gen);
        keep?.(s, e.card.map((l) => `${l.section ? `[${l.section}] ` : ""}${l.text}`));
        return await grade(s, e, ref, w);
      } catch (err) {
        failed.push(`${s.id}: ${(err as Error).message}`);
        return null;
      }
    })
  ).filter((g): g is Grade => !!g);
  return { grades, failed };
}

export interface Summary {
  n: number;
  score: number;
  dims: Record<string, number>;
  falsePer100: number;
  claims: number;
  byCls: Record<string, { n: number; score: number }>;
  issues: Record<string, number>;
}

export function summarize(grades: Grade[]): Summary {
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const dims: Record<string, number> = {};
  for (const d of DIMS) dims[d] = +mean(grades.map((g) => g.dims[d]).filter((v): v is number => v !== null)).toFixed(3);
  const byCls: Summary["byCls"] = {};
  for (const g of grades) {
    byCls[g.cls] ??= { n: 0, score: 0 };
    byCls[g.cls].n++;
    byCls[g.cls].score += g.score;
  }
  for (const k of Object.keys(byCls)) byCls[k].score = +(byCls[k].score / byCls[k].n).toFixed(1);
  const issues: Record<string, number> = {};
  for (const g of grades) for (const i of g.issues) issues[i.code] = (issues[i.code] ?? 0) + 1;
  return {
    n: grades.length,
    score: +mean(grades.map((g) => g.score)).toFixed(2),
    dims,
    falsePer100: +((100 * grades.reduce((n, g) => n + g.falseClaims, 0)) / Math.max(1, grades.length)).toFixed(1),
    claims: grades.reduce((n, g) => n + g.claims, 0),
    byCls,
    issues: Object.fromEntries(Object.entries(issues).sort((a, b) => b[1] - a[1])),
  };
}

export const gitSha = () => {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim() + (execSync("git status --porcelain src", { encoding: "utf8" }).trim() ? "+dirty" : "");
  } catch {
    return "?";
  }
};

/** The failure queue: each issue code with its count, severity and a few cards that show it. */
export function report(sum: Summary, grades: Grade[], cards: Map<string, string[]>, samples: Map<string, Sample>, title: string): string {
  const out: string[] = [`# ${title}`, "", `Cards: ${sum.n}. Mean reward: **${sum.score}**. False claims per 100 cards: **${sum.falsePer100}** (${sum.claims} claims checked).`, ""];
  out.push("| dimension | mean |", "| --- | --- |", ...Object.entries(sum.dims).map(([k, v]) => `| ${k} | ${v} |`), "");
  out.push("| label | cards | reward |", "| --- | --- | --- |", ...Object.entries(sum.byCls).map(([k, v]) => `| ${k} | ${v.n} | ${v.score} |`), "");
  const byCode = new Map<string, { sev: number; n: number; ex: { g: Grade; text: string; detail: string }[] }>();
  for (const g of grades)
    for (const i of g.issues) {
      const e = byCode.get(i.code) ?? { sev: i.sev, n: 0, ex: [] };
      e.n++;
      if (e.ex.length < 4) e.ex.push({ g, text: i.text, detail: i.detail });
      byCode.set(i.code, e);
    }
  out.push("## Failure queue (most damaging first)", "");
  for (const [code, e] of [...byCode.entries()].sort((a, b) => b[1].sev * b[1].n - a[1].sev * a[1].n)) {
    out.push(`### ${code} · severity ${e.sev} · ${e.n} cards`, "");
    for (const x of e.ex) {
      const s = samples.get(x.g.id);
      out.push(`- **${s ? `${s.cm.move.moveNumber}${s.cm.move.color === "w" ? "." : "…"}${s.cm.move.san}` : x.g.id}** (${x.g.cls}) ${x.g.id}`, `  - "${x.text}"`, `  - ${x.detail}`, `  - FEN before: \`${s?.cm.move.fenBefore}\``);
    }
    out.push("");
  }
  out.push("## Lowest-scoring cards", "");
  for (const g of [...grades].sort((a, b) => a.score - b.score).slice(0, 25)) {
    const s = samples.get(g.id);
    out.push(`### ${g.score.toFixed(0)} · ${g.cls} · ${s ? `${s.cm.move.moveNumber}${s.cm.move.color === "w" ? "." : "…"}${s.cm.move.san}` : ""} · ${g.id}`, "");
    for (const l of cards.get(g.id) ?? []) out.push(`> ${l}`, ">");
    out.push("", ...g.issues.map((i) => `- \`${i.code}\` (${i.sev}): ${i.detail}`), "");
  }
  return out.join("\n");
}

async function score() {
  const split = (arg("split", "all") ?? "all") as Split | "all";
  const label = arg("label", "score")!;
  const lab = openLab();
  const samples = allSamples(lab, split).slice(0, Number(arg("n", "100000")));
  log(`scoring ${samples.length} samples (${split})`);
  const cards = new Map<string, string[]>();
  const t0 = Date.now();
  const { grades, failed } = await scoreSamples(lab, samples, DEFAULT_REWARD, Number(arg("concurrency", "8")), (s, c) => cards.set(s.id, c));
  const sum = summarize(grades);
  const dir = `${LAB}/runs/${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${label}`;
  mkdirSync(dir, { recursive: true });
  for (const g of grades) appendJsonl(`${dir}/grades.jsonl`, g);
  writeFileSync(`${dir}/cards.json`, JSON.stringify(Object.fromEntries(cards)));
  writeFileSync(`${dir}/summary.json`, JSON.stringify(sum, null, 2));
  writeFileSync(`${dir}/report.md`, report(sum, grades, cards, new Map(samples.map((s) => [s.id, s])), `Explanation lab: ${label} (${split}, ${gitSha()})`));
  appendJsonl(`${LAB}/history.jsonl`, { ts: new Date().toISOString(), label, split, sha: gitSha(), ...sum, issues: Object.fromEntries(Object.entries(sum.issues).slice(0, 15)), failed: failed.length });
  log(`reward ${sum.score} · false/100 ${sum.falsePer100} · dims ${JSON.stringify(sum.dims)} · ${failed.length} failed · ${((Date.now() - t0) / 1000).toFixed(0)} s · gen cache ${lab.genStats.hits}/${lab.genStats.misses} · ref cache ${lab.refStats.hits}/${lab.refStats.misses}`);
  if (failed.length) log(failed.slice(0, 5).join("\n"));
  log(`report: ${dir}/report.md`);
  lab.close();
}

const commands: Record<string, () => Promise<void>> = { build, score };

export async function main(extra: Record<string, () => Promise<void>> = {}) {
  const cmd = process.argv[2];
  const all = { ...commands, ...extra };
  const run = cmd ? all[cmd] : undefined;
  if (!run) {
    console.log(`usage: npm run lab -- <${Object.keys(all).join("|")}> [options]  (see scripts/lab/README.md)`);
    process.exit(1);
  }
  await run();
  process.exit(0);
}
