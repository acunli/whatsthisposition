/**
 * The referee: a stronger, deeper engine than the one that wrote the explanation (native
 * Stockfish at `REF_DEPTH` against the card's lite-engine probes at 12–14). The critic asks it
 * whether what a sentence claims really happens. Every question is cached, so after the first
 * run grading is pure computation.
 */
import type { Searcher } from "../deep/deep";
import type { EngineLine } from "../engine/client";
import { buildVariation } from "../variation";

export const REF_DEPTH = Number(process.env.LAB_REF_DEPTH ?? 18);

export class Referee {
  constructor(
    readonly search: Searcher,
    readonly depth = REF_DEPTH,
  ) {}

  /** The best line from a position (null when the game is over there). */
  async line(fen: string, multipv = 1): Promise<EngineLine | null> {
    return (await this.lines(fen, multipv))[0] ?? null;
  }

  async lines(fen: string, multipv = 1): Promise<EngineLine[]> {
    try {
      return await this.search({ fen, depth: this.depth, multipv, fresh: true });
    } catch {
      return [];
    }
  }

  /** The best line once `moves` are played from `fen`, with those moves in front. */
  async after(fen: string, moves: string[]): Promise<{ pv: string[]; line: EngineLine | null; fenAfter: string } | null> {
    const v = buildVariation(fen, moves, moves.length);
    if (v.moves.length !== moves.length) return null;
    const fenAfter = v.moves.length ? v.moves[v.moves.length - 1].fenAfter : fen;
    const line = await this.line(fenAfter);
    return { pv: [...moves, ...(line?.pv ?? [])], line, fenAfter };
  }

  /** The best line that starts with `move` (a `searchmoves` search). */
  async forced(fen: string, move: string): Promise<EngineLine | null> {
    try {
      return (await this.search({ fen, depth: this.depth, multipv: 1, searchmoves: [move], fresh: true }))[0] ?? null;
    } catch {
      return null;
    }
  }
}
