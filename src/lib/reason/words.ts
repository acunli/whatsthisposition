/**
 * Plain words for players who don't read chess notation: a move said as an action ("taking the
 * knight on c3 with the pawn"), and an evaluation said as who is better. The notation still goes
 * in brackets after the words, so stronger players can follow it and the board can show it.
 */
import { COLOR_NAME, PIECE_NAME, type Color } from "../chess/types";
import { evalFor, type Evaluation } from "../engine/score";
import type { VariationMove } from "../variation";

type Move = Pick<VariationMove, "san" | "piece" | "to" | "captured" | "promotion" | "isCheck">;
type SidedMove = Move & Pick<VariationMove, "color">;

const thing = (p: string) => (p === "p" ? "the pawn" : `the ${PIECE_NAME[p as keyof typeof PIECE_NAME]}`);

/** The move as an action, in the -ing form ("taking the pawn on g5 with the queen") or as an infinitive ("take…"). */
export function moveAction(m: Move, form: "ing" | "to"): string {
  const v = (ing: string, to: string) => (form === "ing" ? ing : to);
  let s: string;
  if (m.san.startsWith("O-O-O")) s = v("castling queenside", "castle queenside");
  else if (m.san.startsWith("O-O")) s = v("castling kingside", "castle kingside");
  else if (m.promotion) {
    const becomes = `${v("making", "make")} a new ${PIECE_NAME[m.promotion]}`;
    s = m.captured ? `${v("taking", "take")} ${thing(m.captured)} on ${m.to} with the pawn and ${becomes}` : `${v("pushing", "push")} the pawn to ${m.to} and ${becomes}`;
  } else if (m.captured) s = `${v("taking", "take")} ${thing(m.captured)} on ${m.to} with ${thing(m.piece)}`;
  else if (m.piece === "p") s = `${v("pushing", "push")} the pawn to ${m.to}`;
  else s = `${v("moving", "move")} ${thing(m.piece)} to ${m.to}`;
  if (m.san.includes("#")) return `${s}, which is checkmate`;
  if (m.isCheck) return `${s}, giving check`;
  return s;
}

/**
 * The move as a sentence with the piece as its subject: "the knight takes the bishop on b5", "the
 * pawn goes to e4 with check", "White castles kingside". `mate: false` leaves out "and it is checkmate".
 */
export function moveClause(m: SidedMove, mate = true): string {
  let s: string;
  if (m.san.startsWith("O-O-O")) s = `${COLOR_NAME[m.color]} castles queenside`;
  else if (m.san.startsWith("O-O")) s = `${COLOR_NAME[m.color]} castles kingside`;
  else if (m.promotion) {
    const becomes = `becomes a ${PIECE_NAME[m.promotion]}`;
    s = m.captured ? `the pawn takes ${thing(m.captured)} on ${m.to} and ${becomes}` : `the pawn reaches ${m.to} and ${becomes}`;
  } else if (m.captured) s = `${thing(m.piece)} takes ${thing(m.captured)} on ${m.to}`;
  else s = `${thing(m.piece)} goes to ${m.to}`;
  if (m.san.includes("#")) return mate ? `${s} and it is checkmate` : s;
  if (m.isCheck) return `${s} with check`;
  return s;
}

/** "by taking the knight on c3 with the pawn (13.bxc3)". */
export const byMove = (m: Move, label: string) => `by ${moveAction(m, "ing")} (${label})`;
/** "to take the queen on d2 with the pawn (axb4)". */
export const toMove = (m: Move, label: string) => `to ${moveAction(m, "to")} (${label})`;

/** Who is better, in words: "White is winning", "Black is a little better", "the game is level". */
export function standing(e: Evaluation): string {
  if (e.kind === "mate") return e.moves === 0 ? `${COLOR_NAME[e.winner]} has given checkmate` : `${COLOR_NAME[e.winner]} can force checkmate`;
  const v = evalFor(e, "w");
  const side = (c: Color) => COLOR_NAME[c];
  const leader: Color = v > 0 ? "w" : "b";
  const a = Math.abs(v);
  if (a < 50) return "the game is about level";
  if (a < 150) return `${side(leader)} is a little better`;
  if (a < 300) return `${side(leader)} is clearly better`;
  return `${side(leader)} is winning`;
}

/** How `me` stands, as an adjective: "winning", "clearly better", "a little better", "level", "a little worse"… */
export function standingFor(e: Evaluation, me: Color): string {
  if (e.kind === "mate") return e.winner === me ? "able to force checkmate" : "about to be checkmated";
  const v = evalFor(e, me);
  if (v >= 300) return "winning";
  if (v >= 150) return "clearly better";
  if (v >= 50) return "a little better";
  if (v > -50) return "level";
  if (v > -150) return "a little worse";
  if (v > -300) return "clearly worse";
  return "losing";
}

/** "once", "twice", "three times". */
export const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);
