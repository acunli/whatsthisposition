/**
 * Entry point of the lab bundle (scripts/lab/run.mjs): build and score live in cli.ts; the
 * learning commands (tune, fit, serve, diff, adopt, loop) are here.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { DEFAULT_REASON_PARAMS, setReasonParams, type ParamName, type ReasonParams } from "../reason/params";
import { setRanker, type RankerModel } from "../reason/ranker";
import { DEFAULT_REWARD, type RewardWeights } from "./critic";
import { LAB, allSamples, gitSha, main, mapLimit, openLab, scoreSamples, summarize, type Lab } from "./cli";
import { loadGames, reviewGame, type Sample } from "./dataset";
import { cachedSearcher } from "./engine";
import { explainSample } from "./generate";
import { Referee } from "./referee";
import { serve } from "./serve";
import { watch } from "./watch";
import { appendJsonl, readJsonl } from "./store";
import { fitReward, ideaExamples, trainRanker, type IdeaExample, type Preference } from "./train";
import { changedParams, clampParams, tune, type Evaluated } from "./tune";

const arg = (name: string, def?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const readJson = <T>(f: string): T | null => (existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as T) : null);

const TUNE = `${LAB}/tune`;
const championOf = (): ReasonParams => clampParams({ ...DEFAULT_REASON_PARAMS, ...(readJson<ReasonParams>(`${TUNE}/champion.json`) ?? {}) });
const rewardOf = (): RewardWeights => readJson<RewardWeights>(`${LAB}/reward.json`) ?? DEFAULT_REWARD;
function loadRanker() {
  const m = readJson<RankerModel>(`${LAB}/ranker.json`);
  setRanker(m);
  return m;
}

function evaluator(lab: Lab) {
  return async (p: ReasonParams, samples: Sample[], w: RewardWeights): Promise<Evaluated> => {
    setReasonParams(p);
    try {
      const { grades } = await scoreSamples(lab, samples, w, 12);
      return { scores: new Map(grades.map((g) => [g.id, g.score])), falseClaims: grades.reduce((n, g) => n + g.falseClaims, 0), mean: grades.reduce((s, g) => s + g.score, 0) / Math.max(1, grades.length) };
    } finally {
      setReasonParams(DEFAULT_REASON_PARAMS);
    }
  };
}

async function runTune(lab: Lab, generations: number) {
  loadRanker();
  const train = allSamples(lab, "train");
  const val = allSamples(lab, "val");
  log(`tuning on ${train.length} train cards, judged on ${val.length} val cards`);
  const res = await tune({
    train,
    val,
    evaluate: evaluator(lab),
    reward: rewardOf(),
    start: championOf(),
    generations,
    batch: Number(arg("batch", "300")),
    lambda: Number(arg("lambda", "6")),
    patience: Number(arg("patience", "12")),
    outDir: TUNE,
    log,
  });
  log(`${res.converged ? "converged" : "stopped"} after ${res.generations} generations; champion differs from the site in: ${changedParams(res.champion).join(", ") || "nothing"}`);
  return res;
}

async function fit(lab: Lab) {
  const gen = cachedSearcher(lab.pool?.search ?? null, lab.gen, lab.genStats);
  const ref = new Referee(cachedSearcher(lab.pool?.search ?? null, lab.ref, lab.refStats));
  setReasonParams(DEFAULT_REASON_PARAMS);
  setRanker(null);
  const samples = allSamples(lab, "all");
  log(`collecting idea labels from ${samples.length} cards`);
  const ex = (
    await mapLimit(samples, 12, async (s) => {
      try {
        return await ideaExamples(s, await explainSample(s, gen), ref);
      } catch {
        return [] as IdeaExample[];
      }
    })
  ).flat();
  const by = (k: string) => ex.filter((e) => e.split === k);
  log(`idea examples: train ${by("train").length}, val ${by("val").length}, test ${by("test").length}; positive rate ${(ex.reduce((a, e) => a + e.y, 0) / Math.max(1, ex.length)).toFixed(2)}`);
  if (by("train").length >= 200 && by("val").length >= 50) {
    const { model, metrics } = trainRanker(by("train"), by("val"), Number(arg("hidden", "16")));
    const { auc } = await import("./train");
    const { predict } = await import("../reason/ranker");
    const test = by("test");
    metrics.testAuc = auc(test.map((e) => predict(model, e.x)), test.map((e) => e.y));
    metrics.testAucHandWeights = auc(test.map((e) => e.weight), test.map((e) => e.y));
    model.metrics = metrics;
    log(`ranker: val AUC ${metrics.valAuc.toFixed(3)} (hand weights ${metrics.valAucHandWeights.toFixed(3)}), test AUC ${metrics.testAuc.toFixed(3)} (hand ${metrics.testAucHandWeights.toFixed(3)})`);
    if (metrics.valAuc > metrics.valAucHandWeights + 0.01) {
      writeFileSync(`${LAB}/ranker.json`, JSON.stringify(model));
      log(`saved ${LAB}/ranker.json: the tuner can now blend it in (rankerBlend)`);
    } else log("not saved: no better than the hand-set weights on val");
    appendJsonl(`${LAB}/fit-history.jsonl`, { ts: new Date().toISOString(), sha: gitSha(), ...metrics });
  } else log("too few idea examples to train the ranker yet");
  const prefs = readJsonl<Preference & { kind: string }>(`${LAB}/feedback.jsonl`).filter((p) => p.kind === "pair");
  const r = fitReward(prefs);
  if (r) {
    log(`reward model from ${r.n} choices: agrees ${(100 * r.agreeFitted).toFixed(0)}% (hand-set reward ${(100 * r.agreeDefault).toFixed(0)}%)`);
    if (r.agreeFitted > r.agreeDefault) writeFileSync(`${LAB}/reward.json`, JSON.stringify(r.reward, null, 2));
  } else log(`reward model: ${prefs.length} choices so far, needs 25 (npm run lab -- serve)`);
}

/** The cards that change between the site's parameters and the champion's, for the owner to read. */
async function diffReport(lab: Lab, out = `${LAB}/candidate.md`) {
  loadRanker();
  const ch = championOf();
  const changed = changedParams(ch);
  const samples = [...allSamples(lab, "val"), ...allSamples(lab, "test")];
  const render = async (p: ReasonParams) => {
    setReasonParams(p);
    const cards = new Map<string, string[]>();
    const { grades } = await scoreSamples(lab, samples, rewardOf(), 12, (s, c) => cards.set(s.id, c));
    setReasonParams(DEFAULT_REASON_PARAMS);
    return { cards, grades: new Map(grades.map((g) => [g.id, g])) };
  };
  const a = await render(DEFAULT_REASON_PARAMS);
  const b = await render(ch);
  const sa = summarize([...a.grades.values()]);
  const sb = summarize([...b.grades.values()]);
  const lines = [`# Candidate vs the site (${gitSha()})`, "", `Changed: ${changed.join(", ") || "nothing"}`, "", `Held-out cards (val + test): ${sa.n}. Reward ${sa.score} → **${sb.score}**; false claims per 100 cards ${sa.falsePer100} → **${sb.falsePer100}**.`, ""];
  const diffs = samples.filter((s) => (a.cards.get(s.id) ?? []).join("\n") !== (b.cards.get(s.id) ?? []).join("\n"));
  lines.push(`${diffs.length} cards read differently.`, "");
  for (const s of diffs.slice(0, 60)) {
    const ga = a.grades.get(s.id);
    const gb = b.grades.get(s.id);
    lines.push(`## ${s.cm.move.moveNumber}${s.cm.move.color === "w" ? "." : "…"}${s.cm.move.san} (${s.cm.cls}) · ${ga?.score.toFixed(0)} → ${gb?.score.toFixed(0)} · ${s.id}`, "", "**Site:**", ...(a.cards.get(s.id) ?? []).map((l) => `> ${l}`), "", "**Candidate:**", ...(b.cards.get(s.id) ?? []).map((l) => `> ${l}`), "");
  }
  writeFileSync(out, lines.join("\n"));
  log(`diff report: ${out} (${diffs.length} cards differ; held-out reward ${sa.score} → ${sb.score})`);
  return { site: sa, candidate: sb, differ: diffs.length };
}

/** Writes the champion's values into reason/params.ts (the owner reviews the diff before committing). */
function adopt() {
  const ch = championOf();
  const file = "src/lib/reason/params.ts";
  let src = readFileSync(file, "utf8");
  for (const k of Object.keys(DEFAULT_REASON_PARAMS) as ParamName[]) {
    if (ch[k] === DEFAULT_REASON_PARAMS[k]) continue;
    const re = new RegExp(`(\\n  ${k}: )(-?[0-9.]+)(,)`);
    if (!re.test(src)) throw new Error(`can't find ${k} in ${file}`);
    src = src.replace(re, `$1${ch[k]}$3`);
  }
  writeFileSync(file, src);
  log(`wrote ${changedParams(ch).length} values into ${file}: review with git diff, then run the checks`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The continuous loop: fetch and review fresh games, score, retrain the learned models, tune,
 * write the candidate report; when nothing improves and no new games or feedback arrive, wait
 * and look again. Stop it with Ctrl+C; every step resumes from the caches.
 */
async function loop() {
  const lab = openLab();
  const files = (arg("games") ?? "scripts/eval/out/ay7u-nov.json,scripts/eval/out/ay7u-oct.json,scripts/eval/out/lab/fresh.json").split(",");
  const perCycle = Number(arg("new", "10"));
  const gens = Number(arg("gens", "30"));
  const idle = Number(arg("idle-min", "30")) * 60_000;
  const user = arg("user", "Ay7u")!;
  let lastFetch = 0;
  for (let cycle = 1; ; cycle++) {
    mkdirSync(LAB, { recursive: true });
    if (Date.now() - lastFetch > 12 * 3600_000) {
      try {
        execFileSync("node", ["scripts/eval/fetch-games.mjs", user, `${LAB}/fresh.json`, "1"], { stdio: "ignore", timeout: 120_000 });
        log(`fetched ${user}'s newest games`);
      } catch (e) {
        log(`fetch failed: ${(e as Error).message.split("\n")[0]}`);
      }
      lastFetch = Date.now();
    }
    const fresh = loadGames(files.filter((f) => existsSync(f))).filter((g) => !lab.samples.has(g.id)).slice(0, perCycle);
    const gen = cachedSearcher(lab.pool!.search, lab.gen, lab.genStats);
    for (const g of fresh) {
      try {
        lab.samples.set(g.id, await reviewGame(g, lab.pool!.searchers.map(() => gen)));
      } catch (e) {
        log(`review failed ${g.id}: ${(e as Error).message}`);
      }
    }
    const feedbackBefore = readJsonl(`${LAB}/feedback.jsonl`).length;
    log(`cycle ${cycle}: ${fresh.length} new games, ${allSamples(lab).length} cards, ${feedbackBefore} feedback answers`);
    setReasonParams(DEFAULT_REASON_PARAMS);
    const test = allSamples(lab, "test");
    const { grades } = await scoreSamples(lab, test, rewardOf(), 12);
    const sum = summarize(grades);
    appendJsonl(`${LAB}/history.jsonl`, { ts: new Date().toISOString(), label: `loop-${cycle}-site`, split: "test", sha: gitSha(), ...sum, issues: Object.fromEntries(Object.entries(sum.issues).slice(0, 15)) });
    log(`site on test: reward ${sum.score}, false/100 ${sum.falsePer100}`);
    await fit(lab);
    const res = await runTune(lab, gens);
    const d = await diffReport(lab);
    writeFileSync(
      `${LAB}/status.json`,
      JSON.stringify({ ts: new Date().toISOString(), cycle, cards: allSamples(lab).length, converged: res.converged && !fresh.length, site: d.site.score, candidate: d.candidate.score, changed: changedParams(res.champion) }, null, 2),
    );
    const quiet = res.converged && !fresh.length && readJsonl(`${LAB}/feedback.jsonl`).length === feedbackBefore;
    if (quiet) {
      log(`converged: nothing the critic can still improve with this data. Waiting ${idle / 60_000} min for new games or feedback.`);
      const fb = existsSync(`${LAB}/feedback.jsonl`) ? statSync(`${LAB}/feedback.jsonl`).mtimeMs : 0;
      for (let t = 0; t < idle; t += 60_000) {
        await sleep(60_000);
        if (existsSync(`${LAB}/feedback.jsonl`) && statSync(`${LAB}/feedback.jsonl`).mtimeMs !== fb) break;
      }
    }
  }
}

void main({
  tune: async () => {
    const lab = openLab();
    await runTune(lab, Number(arg("gens", "40")));
    await diffReport(lab);
    lab.close();
  },
  fit: async () => {
    const lab = openLab();
    await fit(lab);
    lab.close();
  },
  diff: async () => {
    const lab = openLab();
    await diffReport(lab);
    lab.close();
  },
  serve: async () => {
    const lab = openLab();
    loadRanker();
    await serve(lab, LAB, [...allSamples(lab, "val"), ...allSamples(lab, "test")]);
  },
  adopt: async () => adopt(),
  watch: async () => watch(LAB),
  loop,
});
