import { describe, expect, it } from "vitest";
import { emptyMarks } from "../facts/types";
import { DEFAULT_REASON_PARAMS } from "../reason/params";
import { predict } from "../reason/ranker";
import { buildVariation } from "../variation";
import { parseGain, plainIssues, realized, reward } from "./critic";
import { datedLines, parseLoop, phaseOf } from "./watch";
import { splitOf } from "./dataset";
import { auc, fitReward, trainRanker, type IdeaExample, type Preference } from "./train";
import { clampParams, mutate, paired, rng } from "./tune";

describe("reading claims", () => {
  it("turns material words into points", () => {
    expect(parseGain("wins the queen for a bishop")).toBe(6);
    expect(parseGain("Black answers 12…Nxe4, winning a pawn.")).toBe(1);
    expect(parseGain("wins the exchange once the captures settle")).toBe(2);
    expect(parseGain("It threatens Bxf7+, winning a piece and a pawn, so Black has to spend the next move on it.")).toBe(4);
    expect(parseGain("After 22.Qe3 Qh6, White comes out a pawn up (+1.10).")).toBe(1);
    expect(parseGain("wins 7 points of material")).toBe(7);
    expect(parseGain("develops the knight")).toBeNull();
    expect(parseGain("wins the queen for a rook and a bishop, picking it up with 32…Kxh8")).toBe(1);
    expect(parseGain("Black answers 24…Rxh7, winning a rook and a knight for three pawns.")).toBe(5);
    expect(parseGain("wins a rook for a knight and a pawn once the captures settle")).toBe(1);
    expect(parseGain("White comes out ahead by a rook, a knight and two pawns (+9.10).")).toBe(10);
    expect(parseGain("winning the exchange plus a pawn")).toBe(3);
    expect(parseGain("After 29.Kh1 Rxc8, Black comes out ahead by the queen and two pawns for a rook (−2.80).")).toBe(6);
  });

  it("checks a prepared move against the line that follows", () => {
    const fen = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2";
    const after = buildVariation(fen, ["g1f3", "b8c6", "f1c4"], 3).moves.slice(1);
    const idea = { kind: "prepare" as const, phrase: "prepares Bc4", text: "", tone: "opportunity" as const, evidence: "engine" as const, weight: 12, marks: emptyMarks() };
    expect(realized(idea, after, "w")).toBe(true);
    expect(realized({ ...idea, phrase: "prepares Bb5" }, after, "w")).toBe(false);
  });
});

describe("reward and splits", () => {
  it("averages the dimensions that apply and charges for false claims", () => {
    const dims = { truth: 1, cause: null, plain: 1, specificity: 1, contrast: null, style: 1, brevity: 1 };
    expect(reward(dims, 0)).toBeCloseTo(100);
    expect(reward(dims, 1)).toBeCloseTo(92);
  });

  it("puts a game in one split, about 60/20/20", () => {
    const n = { train: 0, val: 0, test: 0 };
    for (let i = 0; i < 2000; i++) n[splitOf(`https://www.chess.com/game/live/${1e11 + i * 7919}`)]++;
    expect(n.train / 2000).toBeGreaterThan(0.55);
    expect(n.val / 2000).toBeGreaterThan(0.15);
    expect(n.test / 2000).toBeGreaterThan(0.15);
    expect(splitOf("x")).toBe(splitOf("x"));
  });
});

describe("tuning", () => {
  it("keeps parameters within bounds", () => {
    const r = rng(3);
    let p = { ...DEFAULT_REASON_PARAMS };
    for (let i = 0; i < 200; i++) p = mutate(p, r, 0.6, 5);
    expect(p.fork).toBeLessThanOrEqual(DEFAULT_REASON_PARAMS.fork * 4);
    expect(p.fork).toBeGreaterThanOrEqual(DEFAULT_REASON_PARAMS.fork / 4);
    expect(p.headlineSecondRatio).toBeLessThanOrEqual(0.9);
    expect(p.rankerBlend).toBeGreaterThanOrEqual(0);
    expect(clampParams(DEFAULT_REASON_PARAMS)).toEqual(DEFAULT_REASON_PARAMS);
  });

  it("compares two runs card by card", () => {
    const a = { scores: new Map([["x", 50], ["y", 60], ["z", 70]]), falseClaims: 0, mean: 60 };
    const b = { scores: new Map([["x", 52], ["y", 63], ["z", 71]]), falseClaims: 0, mean: 62 };
    const c = paired(a, b);
    expect(c.diff).toBeCloseTo(2);
    expect(c.t).toBeGreaterThan(2);
  });
});

describe("learned models", () => {
  it("measures ranking with AUC", () => {
    expect(auc([0.1, 0.2, 0.8, 0.9], [0, 0, 1, 1])).toBe(1);
    expect(auc([0.9, 0.8, 0.2, 0.1], [0, 0, 1, 1])).toBe(0);
  });

  it("learns a rule the hand-set weights miss", () => {
    const r = rng(9);
    const make = (n: number, split: "train" | "val") =>
      Array.from({ length: n }, (_, i): IdeaExample => {
        const x = Array.from({ length: 6 }, () => r.next());
        // True if both of two features are high (an interaction), unrelated to the "weight".
        return { id: `${split}${i}`, split, kind: "line", weight: r.next(), x, y: x[0] > 0.5 && x[1] > 0.5 ? 1 : 0 };
      });
    const { model, metrics } = trainRanker(make(600, "train"), make(200, "val"), 8, { steps: 800, lr: 0.03 });
    expect(metrics.valAuc).toBeGreaterThan(0.9);
    expect(metrics.valAucHandWeights).toBeLessThan(0.65);
    expect(predict(model, [0.9, 0.9, 0.5, 0.5, 0.5, 0.5])).toBeGreaterThan(predict(model, [0.1, 0.1, 0.5, 0.5, 0.5, 0.5]));
  });

  it("fits the reward to the owner's choices", () => {
    const r = rng(5);
    const card = (brevity: number, truth: number) => ({ dims: { truth, cause: 0.8, plain: 0.8, specificity: 0.8, contrast: null, style: 1, brevity }, falseClaims: 0 });
    // An owner who mostly cares about short cards.
    const prefs: Preference[] = Array.from({ length: 80 }, () => {
      const a = card(r.next(), r.next());
      const b = card(r.next(), r.next());
      return { sample: "s", a, b, choice: a.dims.brevity > b.dims.brevity ? "a" : "b", ts: "" };
    });
    const f = fitReward(prefs)!;
    expect(f.agreeFitted).toBeGreaterThan(f.agreeDefault);
    expect(f.reward.dims.brevity).toBeGreaterThan(f.reward.dims.truth);
  });
});

describe("watch", () => {
  const log = [
    "23:58:10 fetched Ay7u's newest games",
    "23:59:00 cycle 1: 10 new games, 648 cards, 0 feedback answers",
    "23:59:30 site on test: reward 92.34, false/100 8.5",
    "00:01:00 ranker: val AUC 0.803 (hand weights 0.720), test AUC 0.820 (hand 0.712)",
    "00:01:01 tuning on 300 train cards, judged on 80 val cards",
    "00:01:20 val baseline 95.56 (false 40) on 80 cards",
    "00:02:20 gen 0: train +0.12 (t 1.4)  · val champion 95.56 · σ 0.21 · stale 1",
    "00:03:20 gen 1: train +0.40 (t 2.6), val +0.31 (t 1.9) ACCEPTED shoreUp 9→12.5, luft 8→9 · val champion 95.87 · σ 0.25 · stale 0",
    "00:04:00 converged after 2 generations; champion differs from the site in: shoreUp 9→12.5",
    "00:04:30 diff report: scripts/eval/out/lab/candidate.md (56 cards differ; held-out reward 94.17 → 95.03)",
    "00:05:00 cycle 1: 0 new games, 648 cards, 0 feedback answers",
  ].join("\n");
  it("dates UTC-only lines back from the file time, across midnight", () => {
    const lines = datedLines(log, new Date("2026-12-19T00:05:03Z"));
    expect(lines[0].at).toBe("2026-12-18T23:58:10.000Z");
    expect(lines.at(-1)!.at).toBe("2026-12-19T00:05:00.000Z");
  });
  it("reads cycles, the tuning run and restarts", () => {
    const { cycles, tune } = parseLoop(datedLines(log, new Date("2026-12-19T00:05:03Z")));
    expect(cycles).toHaveLength(2);
    expect(cycles[0]).toMatchObject({ i: 1, run: 1, cards: 648, siteReward: 92.34, siteFalse: 8.5, testAuc: 0.82, testHand: 0.712, gens: 2, converged: true, accepted: 1, diffCards: 56, heldSite: 94.17, heldCand: 95.03 });
    expect(cycles[1]).toMatchObject({ i: 2, run: 2, cycle: 1 });
    expect(tune!.baseline).toBe(95.56);
    expect(tune!.gens.map((g) => [g.gen, g.accepted, g.valChampion])).toEqual([[0, false, 95.56], [1, true, 95.87]]);
    expect(tune!.gens[1]).toMatchObject({ valDiff: 0.31, valT: 1.9, changes: "shoreUp 9→12.5, luft 8→9" });
    expect(phaseOf("gen 4: train +0.00 (t 0.0)")).toBe("tuning");
    expect(phaseOf("converged: nothing the critic can still improve")).toBe("idle");
  });
});

describe("plain", () => {
  const line = (text: string) => ({ section: "", text, source: { kind: "line" as const, of: "played" as const } });
  const codes = (t: string) => plainIssues([line(t)]).issues.map((i) => i.code);
  it("flags what a beginner can't read", () => {
    expect(codes("After 23…Rh2 24.Qf3 Rf2 25.Qxf2 gxf2+, White is a piece down (−3.90).")).toContain("plain-move-list");
    expect(codes("The engine prefers 31…Nf6 (+7.58).")).toContain("plain-notation");
    expect(codes("Engine line: 11.d5 Bxc3 12.dxc6 (+1.97).")).toEqual(expect.arrayContaining(["plain-move-list", "plain-tangled"]));
    expect(codes("Wins the exchange.")).toContain("plain-jargon");
    expect(codes("The score is 2.50 now, +2.50.")).toContain("plain-bare-eval");
  });
  it("accepts moves in words, verdicts and explained terms", () => {
    expect(codes("Black answers by moving the rook to h2 (23…Rh2), attacking the queen.")).toEqual([]);
    expect(codes("If both sides play well from here, the queens are traded. White is clearly better (+2.87).")).toEqual([]);
    expect(codes("The knight forks the queen and the rook: both can't be saved at once.")).toEqual([]);
    expect(plainIssues([line("23.Qf5 is the best move here.")]).plain).toBe(1);
  });
});
