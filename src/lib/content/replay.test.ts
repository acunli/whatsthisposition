import { describe, expect, it } from "vitest";
import { replay } from "./replay";

const sq = (s: string) => s.charCodeAt(0) - 97 + (s.charCodeAt(1) - 49) * 8;

/** The id of the piece standing on a square after `ply` moves. */
function on(r: ReturnType<typeof replay>, ply: number, s: string) {
  return r.squares[ply].findIndex((x) => x === sq(s));
}

describe("replay", () => {
  it("reads the starting position", () => {
    const r = replay("");
    expect(r.pieces).toHaveLength(32);
    expect(r.squares).toHaveLength(1);
    expect(r.pieces[on(r, 0, "e1")]).toEqual({ kind: "k", color: "w" });
    expect(r.pieces[on(r, 0, "d8")]).toEqual({ kind: "q", color: "b" });
  });

  it("moves pieces and takes them", () => {
    const r = replay("e2e4 d7d5 e4d5");
    const pawn = on(r, 0, "e2");
    const taken = on(r, 0, "d7");
    expect(r.squares[3][pawn]).toBe(sq("d5"));
    expect(r.squares[3][taken]).toBe(-1);
    expect(r.moves[2].captured).toEqual([taken, sq("d5")]);
  });

  it("castles both ways, moving the rook too", () => {
    const r = replay("e2e4 e7e5 g1f3 b8c6 f1c4 d7d6 e1g1 c8g4 d2d3 d8d7 b1c3 e8c8");
    expect(r.pieces[on(r, 12, "g1")].kind).toBe("k");
    expect(r.pieces[on(r, 12, "f1")].kind).toBe("r");
    expect(r.moves[6].moves).toHaveLength(2);
    expect(r.pieces[on(r, 12, "c8")].kind).toBe("k");
    expect(r.pieces[on(r, 12, "d8")].kind).toBe("r");
    expect(on(r, 12, "a8")).toBe(-1);
  });

  it("takes en passant from beside the pawn", () => {
    const r = replay("e2e4 a7a6 e4e5 d7d5 e5d6");
    const black = on(r, 4, "d5");
    expect(r.moves[4].captured).toEqual([black, sq("d5")]);
    expect(r.squares[5][black]).toBe(-1);
    expect(on(r, 5, "d6")).toBe(on(r, 0, "e2"));
  });

  it("promotes", () => {
    const r = replay("a7a8q", "4k3/P7/8/8/8/8/8/4K3 w - - 0 1");
    const pawn = on(r, 0, "a7");
    expect(r.kinds[0][pawn]).toBe("p");
    expect(r.kinds[1][pawn]).toBe("q");
    expect(r.moves[0].promotion).toEqual([pawn, "q"]);
  });

  it("stops at a move from an empty square", () => {
    expect(replay("e2e4 e2e4").moves).toHaveLength(1);
  });
});
