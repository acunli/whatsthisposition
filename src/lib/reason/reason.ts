/**
 * Move reasoning: why a move is good (or what goes wrong), from the board and from
 * targeted engine probes. Works for any position; nothing here knows about a game.
 *
 * Probes (each optional, all through the injected Searcher):
 *  - the line after the move (if not supplied);
 *  - the threat: let the mover move again (null move) and see what it wins;
 *  - the opponent's threat before the move, and whether the move stops it;
 * Board ideas come from ideas.ts and are weighted up when the engine line uses them.
 */
import { Chess } from "chess.js";
import { attacksFrom } from "../chess/board";
import { placementFromFen } from "../chess/fen";
import { COLOR_NAME, PIECE_NAME, other, type Color, type Square } from "../chess/types";
import type { Searcher } from "../deep/deep";
import { evalFor, formatEval, type Evaluation } from "../engine/score";
import { emptyMarks, type Marks } from "../facts/types";
import { buildVariation, type VariationMove } from "../variation";
import { boardIdeas, consequences, gainWords, netCaptures, nm, type IdeaContext } from "./ideas";
import { narrate } from "./line";
import { RP } from "./params";
import { rerank } from "./ranker";
import type { Alternative, Idea, MoveReasoning } from "./types";
import { byMove, moveClause, standingFor, toMove } from "./words";

export interface LineInput {
  pv: string[];
  eval: Evaluation;
  depth: number;
}

export interface ReasonInput {
  /** Position before the move. */
  fen: string;
  uci: string;
  /** The engine's line starting with this move (searched if missing and a searcher is given). */
  line?: LineInput;
  /** The engine's best and second-best lines from `fen` (for comparisons). */
  best?: LineInput;
  second?: LineInput;
  search?: Searcher;
  depth?: number;
  /** Which engine probes to run (default: all). */
  probes?: { threat?: boolean; opponentThreat?: boolean };
  /** The opponent's threat in `fen`, if already worked out (null: there is none). */
  threatBefore?: ThreatInfo | null;
}

/** A threat the side not to move would carry out if it were its turn. */
export interface ThreatInfo {
  uci: string;
  san: string;
  label: string;
  /** The threatened move itself, to say it in words (`toMove`). */
  move: VariationMove;
  /** "winning the bishop on g4", "with mate in 2", … */
  why: string;
  /** How much it would gain, mover-relative centipawns (large for mate). */
  size: number;
  mates: boolean;
  marks: Marks;
  /** The threat line from the position where the other side passes. */
  line: { fen: string; pv: string[]; label: string };
}

const clamp = (n: number) => Math.max(-3000, Math.min(3000, n));
const mv = (e: Evaluation, c: Color) => clamp(evalFor(e, c));
export const moveLabel = (m: { moveNumber: number; color: Color; san: string }) => `${m.moveNumber}${m.color === "w" ? "." : "…"}${m.san}`;
const short = (m: { color: Color; san: string }) => `${m.color === "w" ? "" : "…"}${m.san}`;

/** The position with the other side to move (null move), or null if that's illegal. */
export function nullMove(fen: string): string | null {
  const parts = fen.split(" ");
  parts[1] = parts[1] === "w" ? "b" : "w";
  parts[3] = "-";
  const f = parts.join(" ");
  try {
    const c = new Chess(f);
    // The side that just "passed" must not be giving check.
    const back = new Chess(fen);
    if (back.inCheck()) return null;
    void c;
    return f;
  } catch {
    return null;
  }
}

const DOUBLE = new Set(["pin", "trap", "win", "hit", "grab", "stop", "drop", "cut"]);

/** "forks the king" → "forking the king", "pins x" → "pinning x", "takes x" → "taking x". */
export function gerund(phrase: string): string {
  return phrase.replace(/^([a-z]+?)(e?s)\b/, (_, stem: string, ending: string) => {
    let base = stem + (ending === "es" && /(ss|sh|ch|x|z)$/.test(stem) ? "" : ending === "es" ? "e" : "");
    if (base.endsWith("e") && !base.endsWith("ee")) base = base.slice(0, -1);
    if (DOUBLE.has(base)) base += base[base.length - 1];
    return `${base}ing`;
  });
}

const CONCRETE = new Set(["mate", "material", "fork", "pin", "skewer", "attack", "king-attack", "promotion", "restrict", "defender"]);

/** What a move would achieve, in one phrase: "winning the bishop", "with mate in 2", or its sharpest board idea. */
function purpose(fen: string, pv: string[], e: Evaluation, mover: Color, backing?: number): string {
  if (e.kind === "mate" && e.winner === mover) return `with mate in ${e.moves}`;
  // The threat itself and the replies to it. A short window can stop in mid-exchange and a long one
  // runs into later play: the smaller of the two is what the threat surely wins.
  const short4 = netCaptures(fen, pv, mover, 4, 2);
  const long8 = netCaptures(fen, pv, mover, 8, 2);
  const net = short4.swing <= long8.swing ? short4 : long8;
  // A threat whose eval swing (`backing`, cp) is well short of the material only looks like it wins it.
  const backed = backing === undefined || backing >= RP.threatBackPerPoint * Math.min(net.swing, 9);
  if (net.swing >= 1 && backed) return `winning ${gainWords(net)}`;
  const v = buildVariation(fen, pv, 8);
  const first = v.moves[0];
  if (!first) return "";
  const ctx: IdeaContext = { after: v.moves.slice(1), evalAfter: mv(e, mover) };
  const top = boardIdeas(first, ctx).find((i) => CONCRETE.has(i.kind));
  // The idea's own "picking it up with 8.bxc4" names a move of a line that isn't on the board: drop it.
  if (top) return gerund(top.phrase).replace(/, picking it up with .+$/, "");
  return first.isCheck ? "with a dangerous check" : "";
}

/**
 * What a threat wins, said once: nothing when the move already says it ("takes the bishop" needs no
 * "winning a bishop"), and a mate in words.
 */
function threatTail(t: ThreatInfo): string {
  if (!t.why) return "";
  const n = t.why.match(/^with mate in (\d+)$/);
  if (n) return Number(n[1]) <= 1 ? "" : `, leading to checkmate in ${n[1]} moves`;
  if (t.move.captured && t.why === `winning ${t.move.captured === "q" ? "the" : "a"} ${PIECE_NAME[t.move.captured]}`) return "";
  if (t.move.isCheck && /check$/.test(t.why)) return "";
  return `, ${t.why}`;
}

/** What a threat is after, short enough for a headline: "checkmate", "to win a bishop", else the move. */
function threatGoal(t: ThreatInfo): string {
  if (t.mates) return "checkmate";
  const w = t.why.match(/^winning (.+)$/);
  if (w) return `to win ${w[1]}`;
  return `${toMove(t.move, t.label)}${t.why ? `, ${t.why}` : ""}`;
}

/** "This threatens to win a rook (Bh5+)." The move goes in brackets unless the goal already names it. */
const threatSentence = (t: ThreatInfo) => {
  const g = threatGoal(t);
  return ` This threatens ${g}${g.includes(`(${t.label})`) ? "" : ` (${t.label})`}.`;
};

/** The opponent's best move if the side to move passed: their threat, if it's concrete. */
export async function findThreat(fen: string, search: Searcher, depth: number, reference: Evaluation): Promise<ThreatInfo | null> {
  const nf = nullMove(fen);
  if (!nf) return null;
  const them = nf.split(" ")[1] as Color;
  const me = other(them);
  const r = (await search({ fen: nf, depth, multipv: 1 }))[0];
  const rm = r?.pv.length ? buildVariation(nf, r.pv, 1).moves[0] : undefined;
  if (!r || !rm) return null;
  const size = mv(reference, me) - mv(r.eval, me);
  const mates = r.eval.kind === "mate" && r.eval.winner === them;
  const net = netCaptures(nf, r.pv, them, 8);
  // A real threat wins material, mates, or is a check the engine rates very highly.
  if (!(mates || (size >= RP.threatMinSize && net.swing >= 1) || (size >= RP.threatCheckSize && rm.isCheck))) return null;
  return {
    uci: rm.uci,
    san: rm.san,
    label: short(rm),
    move: rm,
    // A mating move says "which is checkmate" itself.
    why: rm.san.includes("#") ? "" : purpose(nf, r.pv, r.eval, them, size),
    size,
    mates,
    marks: { ...emptyMarks(), arrows: [{ from: rm.from, to: rm.to, tone: "danger" }] },
    line: { fen: nf, pv: r.pv, label: short(rm) },
  };
}

function headlineOf(label: string, ideas: Idea[]): string {
  const good = ideas.filter((i) => i.tone !== "danger");
  if (!good.length) return `${label} is a quiet move: its point shows up in the engine line.`;
  const [a, ...rest] = good;
  // "wins a pawn and threatens to win a pawn" is one pawn said twice.
  const gain = (p: string) => p.match(/^(?:wins|threatens to win) (.+)$/)?.[1];
  const same = (x: Idea) => !!gain(a.phrase) && gain(a.phrase) === gain(x.phrase);
  const b = rest.find((x) => x.kind !== a.kind && x.weight >= a.weight * RP.headlineSecondRatio && !a.phrase.includes(x.phrase) && !same(x));
  if (!b) return `${label} ${a.phrase}.`;
  // Two long ideas read better as two sentences than as one with "and" in the middle.
  if ((a.phrase + " " + b.phrase).split(" ").length > 18) return `${label} ${a.phrase}. It also ${b.phrase}.`;
  return `${label} ${a.phrase}${a.phrase.includes(",") ? "," : ""} and ${b.phrase}.`;
}

export async function reasonMove(inp: ReasonInput): Promise<MoveReasoning | null> {
  const first = buildVariation(inp.fen, [inp.uci], 1).moves[0];
  if (!first) return null;
  const me = first.color;
  const them = other(me);
  const depth = inp.depth ?? 14;
  const search = inp.search;
  const probes = { threat: true, opponentThreat: true, ...inp.probes };

  let line = inp.line && inp.line.pv[0] === inp.uci ? inp.line : undefined;
  if (!line && search) {
    const after = (await search({ fen: first.fenAfter, depth, multipv: 1 }))[0];
    line = after ? { pv: [inp.uci, ...after.pv], eval: after.eval, depth: after.depth } : undefined;
  }
  const evalAfter = line?.eval ?? inp.best?.eval ?? { kind: "cp", cp: 0 };
  const afterMoves: VariationMove[] = line ? buildVariation(first.fenAfter, line.pv.slice(1), 10).moves : [];
  const nearBest = !inp.best || inp.best.pv[0] === inp.uci || mv(evalAfter, me) >= mv(inp.best.eval, me) - RP.nearBest;
  const ideas = boardIdeas(first, { after: afterMoves, evalAfter: mv(evalAfter, me), goodMove: nearBest });

  // What does the move threaten? Only new, concrete threats (not "I could take back" after a capture).
  const reply = afterMoves[0];
  const recapture = !!(first.captured && reply?.captured && reply.to === first.to);
  if (search && probes.threat && !first.isCheck && !first.san.includes("#") && !recapture) {
    const t = await findThreat(first.fenAfter, search, Math.max(10, depth - 2), evalAfter);
    if (t) {
      const bp = placementFromFen(inp.fen);
      const from = t.uci.slice(0, 2) as Square;
      const to = t.uci.slice(2, 4) as Square;
      const existed = from !== first.to && bp[from]?.color === me && !!bp[to] && bp[to]!.color === them && attacksFrom(bp, from).includes(to);
      if (!existed) {
        ideas.push({
          kind: "threat",
          phrase: `threatens ${threatGoal(t)}`,
          text: `If ${COLOR_NAME[them]} doesn't react, ${moveClause(t.move)} (${t.label})${threatTail(t)}.`,
          tone: "opportunity",
          evidence: "engine",
          weight: t.mates ? RP.threatMate : RP.threatBase + Math.min(RP.threatMax, t.size / RP.threatScale),
          marks: { ...emptyMarks(), arrows: t.marks.arrows.map((a) => ({ ...a, tone: "opportunity" as const, dashed: true })) },
          line: t.line,
        });
      }
    }
  }

  // What was the opponent threatening, and does this move deal with it?
  let opponentThreat: MoveReasoning["opponentThreat"];
  if (search && probes.opponentThreat) {
    const th = inp.threatBefore !== undefined ? inp.threatBefore : await findThreat(inp.fen, search, Math.max(10, depth - 2), inp.best?.eval ?? evalAfter);
    if (th) {
      let parried = true;
      // The engine answers with the threatened move itself: it is still a threat only if it still wins something.
      let replayed = false;
      const legalNow = new Chess(first.fenAfter).moves({ verbose: true }).some((x) => x.lan === th.uci);
      if (legalNow && reply?.uci !== th.uci) {
        const test = (await search({ fen: first.fenAfter, depth: Math.max(10, depth - 2), multipv: 1, searchmoves: [th.uci] }))[0];
        if (test) parried = mv(test.eval, me) >= mv(evalAfter, me) - RP.parryTolerance;
      } else if (reply?.uci === th.uci && line) {
        replayed = true;
        const mated = evalAfter.kind === "mate" && evalAfter.winner === them;
        parried = !(mated || netCaptures(first.fenAfter, line.pv.slice(1), them, 8).swing >= 1);
      }
      const text = `${COLOR_NAME[them]} was threatening ${toMove(th.move, th.label)}${threatTail(th)}.`;
      opponentThreat = { san: th.san, text, parried, marks: th.marks, line: th.line };
      // When the reply is that very move, "stops …Bxc5" would contradict the line: say nothing either way.
      if (parried && !first.isCheck && !replayed) {
        // The threatened piece is the one moving (not a pawn making luft against a mate).
        const saves = th.uci.slice(2, 4) === first.from && first.piece !== "p" && !th.mates;
        if (saves) {
          // The threatened piece is the one moving: say it steps away, and drop the plainer "saves" idea.
          const i = ideas.findIndex((x) => x.kind === "defence" && x.phrase.startsWith("saves"));
          if (i >= 0) ideas.splice(i, 1);
        }
        const pieceName = saves ? nm(placementFromFen(inp.fen), first.from).replace(/^the /, "") : "";
        ideas.push({
          kind: "parry",
          phrase: saves
            ? first.captured
              ? `trades off the attacked ${pieceName.split(" on ")[0]} instead of losing it`
              : `moves the ${pieceName.split(" on ")[0]} out of danger`
            : th.mates
              ? `stops the checkmate threat (${th.label})`
              : `stops ${COLOR_NAME[them]}'s threat${/^to win /.test(threatGoal(th)) ? ` ${threatGoal(th)}` : ""} (${th.label})`,
          text: saves ? `${text} ${first.captured ? `The ${pieceName.split(" on ")[0]} takes something with it instead.` : `The ${pieceName.split(" on ")[0]} steps away.`}` : `${text} This move stops it.`,
          tone: "info",
          evidence: "engine",
          weight: th.mates ? RP.parryMate : RP.parryBase + Math.min(RP.parryMax, th.size / RP.parryScale),
          marks: th.marks,
          line: th.line,
        });
      }
    }
  }

  // Why not the next-best move? (For strong moves, when the gap is real.)
  const alternatives: Alternative[] = [];
  const isBest = inp.best?.pv[0] === inp.uci;
  const second = isBest ? inp.second : inp.best;
  if (second && second.pv[0] !== inp.uci && line) {
    const gap = mv(evalAfter, me) - mv(second.eval, me);
    const sv = buildVariation(inp.fen, second.pv, 6).moves;
    if (sv[0] && (isBest ? gap >= RP.altGap : true)) {
      const rep = sv[1];
      const repIdea = rep ? purpose(sv[0].fenAfter, second.pv.slice(1), second.eval, them) : "";
      let threat = "";
      // A reply with no point of its own: what it threatens next is usually why the alternative is worse.
      if (rep && !repIdea && isBest && search && !rep.san.includes("#")) {
        const t = await findThreat(rep.fenAfter, search, Math.max(10, depth - 2), second.eval).catch(() => null);
        if (t) threat = threatSentence(t);
      }
      const was = standingFor(evalAfter, me);
      const would = standingFor(second.eval, me);
      const compare = `${COLOR_NAME[me]} would be ${would === was ? `${would}, but by less` : `${would} instead of ${was}`} (${formatEval(second.eval)} against ${formatEval(evalAfter)}).`;
      const text = isBest
        ? `${moveLabel(sv[0])} is weaker${rep ? `: ${COLOR_NAME[them]} answers ${byMove(rep, moveLabel(rep))}${repIdea ? `, ${repIdea}` : ""}` : ""}.${threat} ${compare}`
        : gap > RP.aboutAsGood
          ? `${moveLabel(sv[0])} is about as good: the engine sees almost no difference.`
          : `${moveLabel(sv[0])} was a little stronger (${formatEval(second.eval)}).`;

      alternatives.push({
        san: sv[0].san,
        text,
        pv: second.pv,
        marks: { ...emptyMarks(), arrows: [{ from: sv[0].from, to: sv[0].to, tone: "danger", dashed: true }] },
        line: { fen: inp.fen, pv: second.pv, label: moveLabel(sv[0]) },
      });
    }
  }

  // The opponent's answer in the engine line, and what it does (the refutation, for a bad move).
  let refutation: MoveReasoning["refutation"];
  if (reply) {
    const net = netCaptures(inp.fen, line!.pv, them, 12, 4);
    const wins = net.swing >= 1 ? `winning ${gainWords(net)}` : "";
    // The reply's own "material" idea would count a recapture as a win; the line total above is what counts.
    const rideas = boardIdeas(reply, { after: afterMoves.slice(1), evalAfter: -mv(evalAfter, me) }).filter((i) => i.kind !== "material" && i.kind !== "trade");
    const top = rideas.find((i) => CONCRETE.has(i.kind) || i.kind === "threat" || i.kind === "check");
    const recapture2 = !!(first.captured && reply.captured && reply.to === first.to);
    const extra = top ? gerund(top.phrase) : "";
    const damage = wins ? [] : consequences(inp.fen, line!.pv, me);
    const leaves = damage.length ? ` ${COLOR_NAME[me]} is left with ${damage.slice(0, 2).join(" and ")}.` : "";
    let threat = "";
    // The move itself is said in words below ("by taking the knight on c3 with the pawn"): only what it achieves here.
    const what = wins || extra;
    const marks: Marks = { ...emptyMarks(), arrows: [{ from: reply.from, to: reply.to, tone: "danger" }], squares: top?.marks.squares ?? [] };
    // A reply that wins nothing and has no point of its own: what it threatens is why the move was bad.
    // Not after a capture: with a recapture pending, a threat found by passing isn't a real one.
    if (!what && !leaves && search && !nearBest && !reply.san.includes("#") && !reply.captured) {
      const t = await findThreat(reply.fenAfter, search, Math.max(10, depth - 2), evalAfter).catch(() => null);
      if (t) {
        threat = threatSentence(t);
        marks.arrows.push(...t.marks.arrows.map((a) => ({ ...a, dashed: true })));
      }
    }
    refutation = {
      san: reply.san,
      text: `${COLOR_NAME[them]} answers ${recapture2 ? `by taking back with ${reply.piece === "p" ? "the pawn" : `the ${PIECE_NAME[reply.piece]}`} (${moveLabel(reply)})` : byMove(reply, moveLabel(reply))}${what ? `, ${what}` : ""}.${leaves}${threat}`,
      marks,
      line: { fen: first.fenAfter, pv: line!.pv.slice(1), label: moveLabel(reply) },
    };
  }

  ideas.sort((a, b) => b.weight - a.weight);
  const ranked = rerank(ideas, { move: first, evalAfter: mv(evalAfter, me), nearBest });
  const label = moveLabel(first);
  return {
    uci: inp.uci,
    san: first.san,
    label,
    headline: headlineOf(label, ranked),
    ideas: ranked,
    line: line ? narrate(first.fenAfter, line.pv.slice(1), evalAfter, me, 12, inp.fen) : undefined,
    alternatives,
    opponentThreat,
    refutation,
  };
}
