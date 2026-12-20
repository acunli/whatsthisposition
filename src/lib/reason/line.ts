/** Tells the story of an engine line: trades, material won, promotions and mates. */
import { placementFromFen } from "../chess/fen";
import { COLOR_NAME, PIECE_NAME, type Color } from "../chess/types";
import { evalFor, formatEval, type Evaluation } from "../engine/score";
import { materialSummary } from "../facts/material";
import { buildVariation, type VariationMove } from "../variation";
import { relRank } from "./geometry";
import { gainWords, materialWords } from "./ideas";
import { RP } from "./params";
import { standing } from "./words";

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
import type { LineStory } from "./types";

export function scoreSheet(moves: VariationMove[]): string {
  return moves.map((m, i) => (m.color === "w" ? `${m.moveNumber}.${m.san}` : i === 0 ? `${m.moveNumber}…${m.san}` : m.san)).join(" ");
}

/**
 * @param baseFen where material is counted from (default `fen`): pass the position
 *   before the move being explained, so a capture by that move counts.
 */
export function narrate(fen: string, pv: string[], e: Evaluation, mover: Color, maxPlies = 12, baseFen?: string): LineStory | undefined {
  const v = buildVariation(fen, pv, maxPlies);
  if (!v.moves.length) return undefined;
  // Show about six plies, extended so the line doesn't stop in the middle of an exchange, on a check
  // or with a pawn one step from promoting: material is only counted where it has settled.
  const unsettled = (i: number) => {
    const a = v.moves[i - 1];
    return !!a.captured || a.isCheck || !!v.moves[i]?.captured || (a.piece === "p" && !a.promotion && relRank(a.to, a.color) === 6);
  };
  let end = Math.min(v.moves.length, 6);
  while (end < v.moves.length && unsettled(end)) end++;
  const moves = v.moves.slice(0, end);
  const settled = !unsettled(end);
  const events: string[] = [];
  for (let i = 0; i < moves.length; i++) {
    const a = moves[i];
    const b = moves[i + 1];
    if (a.captured && b?.captured && b.to === a.to && a.captured === b.captured) {
      if (a.captured !== "p") events.push(`the ${PIECE_NAME[a.captured]}s are traded`);
      i++;
      continue;
    }
    if (a.promotion) events.push(`a pawn becomes a new ${PIECE_NAME[a.promotion]} on ${a.to}`);
  }
  const mate = moves[moves.length - 1].san.includes("#");
  if (mate) events.push("it ends in checkmate");
  // Far down a line the engine's moves are guesses: count material only within about eight plies.
  else if (settled && end <= RP.lineMaterialPlies) {
    const base = placementFromFen(baseFen ?? fen);
    const last = placementFromFen(moves[moves.length - 1].fenAfter);
    const start = materialSummary(base).diff;
    const endDiff = materialSummary(last).diff - start;
    const forMover = mover === "w" ? endDiff : -endDiff;
    // Only when the engine agrees: "a pawn up (0.00)" or "a piece down (+2.07)" would mislead.
    const ev = Math.max(-3000, Math.min(3000, evalFor(e, mover)));
    const lost = (c: Color) => {
      const out: string[] = [];
      for (const t of ["q", "r", "b", "n", "p"]) {
        const n = (p: typeof base) => Object.values(p).filter((x) => x?.color === c && x.type === t).length;
        for (let k = n(last); k < n(base); k++) out.push(t);
      }
      return out;
    };
    const named = (gain: number, mine: string[], theirs: string[]) => ([1, 2, 3, 4, 5, 9].includes(gain) ? `${materialWords(gain)}` : gainWords({ mine, theirs, swing: gain }));
    const them: Color = mover === "w" ? "b" : "w";
    // The eval must back the material up roughly to scale (half a pawn per point, up to two pawns).
    const backs = (n: number) => RP.lineBackPerPoint * Math.min(n, 4);
    if (forMover >= 1 && ev >= backs(forMover)) {
      const w = named(forMover, lost(them), lost(mover));
      events.push([1, 2, 3, 4, 5, 9].includes(forMover) ? `${COLOR_NAME[mover]} comes out ${w} up` : `${COLOR_NAME[mover]} comes out ahead by ${w}`);
    } else if (forMover <= -1 && ev <= -backs(-forMover)) {
      const w = named(-forMover, lost(mover), lost(them));
      events.push([1, 2, 3, 4, 5, 9].includes(-forMover) ? `${COLOR_NAME[mover]} is ${w} down` : `${COLOR_NAME[mover]} is behind by ${w}`);
    }
  }
  const sheet = scoreSheet(moves);
  const list = [...new Set(events)];
  const joined = list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}` : list[0];
  // In words, without the moves: the sentence itself opens the line on the board (its label isn't in the text).
  // Who stands better first, then how: "White is winning if both sides play well: the knights are traded…".
  const text = mate
    ? `If both sides play well, ${joined} (${formatEval(e)}).`
    : list.length
      ? `${cap(standing(e))} if both sides play well: ${joined} (${formatEval(e)}).`
      : `${cap(standing(e))} if both sides play well (${formatEval(e)}).`;
  return { moves: sheet, text, eval: e, line: { fen, pv: moves.map((m) => m.uci), label: sheet } };
}
