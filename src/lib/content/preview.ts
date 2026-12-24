import type { Color } from "../chess/types";
import type { MoveClass } from "../review/classify";

/** One of the game's key moments, with the position after it, for the home page's review preview. */
export interface PreviewMoment {
  /** Half-moves played up to and including this move (1 = White's first). */
  ply: number;
  /** "23.Rxf7" */
  name: string;
  cls: MoveClass;
  /** The review's headline and its first points, as the review wrote them. */
  headline: string;
  points: string[];
  /** The position after the move, and the move itself. */
  fen: string;
  from: string;
  to: string;
}

/**
 * A reviewed game from /games, cut down to what the home page's preview shows: the players,
 * their accuracy, White's winning chances after every move and the key moments. A few kilobytes,
 * so the prerendered page stays small.
 */
export interface PreviewGame {
  slug: string;
  white: string;
  black: string;
  whiteElo?: string;
  blackElo?: string;
  result: string;
  opening: string | null;
  accuracy: { w: number | null; b: number | null };
  /** The side the board is drawn from. */
  as: Color;
  /** White's winning chances (0–100) at the start and after every move. */
  curve: number[];
  /** Every move in UCI ("e2e4 e7e5 g1f3 …"), for the hero's 3D board to replay. */
  moves: string;
  /** The position the game starts from, when it isn't the usual one. */
  start?: string;
  moments: PreviewMoment[];
  /** The moment shown first. */
  first: number;
}
