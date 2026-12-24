import type { Color } from "../chess/types";

/**
 * A game as the home page's 3D board plays it: every piece with a stable id, and where each
 * one stands at the start and after every move. Only what a replay needs: moves come as UCI
 * from a game that was already checked when it was reviewed, so nothing here validates them
 * (a move from an empty square ends the replay there).
 */

export type PieceKind = "p" | "n" | "b" | "r" | "q" | "k";

export interface ReplayPiece {
  kind: PieceKind;
  color: Color;
}

export interface ReplayMove {
  /** The pieces that move, as [id, from, to]: two when castling. Squares are 0 (a1) to 63 (h8). */
  moves: [number, number, number][];
  /** The piece taken, as [id, square]: not the destination for en passant. */
  captured: [number, number] | null;
  /** A pawn promoted, as [id, new kind]. */
  promotion: [number, PieceKind] | null;
}

export interface Replay {
  pieces: ReplayPiece[];
  /** Each piece's square, or -1 once taken: at the start (index 0) and after every move. */
  squares: Int8Array[];
  /** Each piece's kind at the start and after every move (a promotion changes it). */
  kinds: PieceKind[][];
  /** The moves: moves[k] leads from squares[k] to squares[k + 1]. */
  moves: ReplayMove[];
}

export const INITIAL_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

const square = (s: string) => s.charCodeAt(0) - 97 + (s.charCodeAt(1) - 49) * 8;

export function replay(uci: string, start: string = INITIAL_FEN): Replay {
  const pieces: ReplayPiece[] = [];
  const at = new Int16Array(64).fill(-1);
  const first: number[] = [];
  start
    .split(" ")[0]
    .split("/")
    .forEach((row, i) => {
      let f = 0;
      for (const ch of row) {
        if (ch >= "1" && ch <= "8") {
          f += +ch;
          continue;
        }
        const s = f + (7 - i) * 8;
        at[s] = pieces.length;
        first.push(s);
        pieces.push({ kind: ch.toLowerCase() as PieceKind, color: ch === ch.toUpperCase() ? "w" : "b" });
        f++;
      }
    });

  let sq = Int8Array.from(first);
  let kind = pieces.map((p) => p.kind);
  const squares = [sq];
  const kinds = [kind];
  const moves: ReplayMove[] = [];

  for (const tok of uci.split(" ")) {
    if (tok.length < 4) continue;
    const from = square(tok.slice(0, 2));
    const to = square(tok.slice(2, 4));
    const id = at[from];
    if (id < 0) break;
    sq = sq.slice();
    const k = kind[id];
    const move: ReplayMove = { moves: [[id, from, to]], captured: null, promotion: null };

    let taken = at[to];
    let takenAt = to;
    if (taken < 0 && k === "p" && from % 8 !== to % 8) {
      // En passant: the pawn taken stands beside the one moving, on its starting rank.
      takenAt = (to % 8) + (from >> 3) * 8;
      taken = at[takenAt];
    }
    if (taken >= 0) {
      move.captured = [taken, takenAt];
      sq[taken] = -1;
      at[takenAt] = -1;
    }

    at[from] = -1;
    at[to] = id;
    sq[id] = to;

    if (k === "k" && Math.abs((to % 8) - (from % 8)) === 2) {
      const rank = from - (from % 8);
      const [rf, rt] = to % 8 > from % 8 ? [rank + 7, rank + 5] : [rank, rank + 3];
      const rook = at[rf];
      if (rook >= 0) {
        move.moves.push([rook, rf, rt]);
        at[rf] = -1;
        at[rt] = rook;
        sq[rook] = rt;
      }
    }

    if (tok.length > 4) {
      const promoted = tok[4].toLowerCase() as PieceKind;
      kind = kind.slice();
      kind[id] = promoted;
      move.promotion = [id, promoted];
    }

    moves.push(move);
    squares.push(sq);
    kinds.push(kind);
  }

  return { pieces, squares, kinds, moves };
}
