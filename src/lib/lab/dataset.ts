/**
 * The lab's dataset: real games, reviewed exactly as the site reviews them (first pass at the
 * review depth, tactical positions again deeper, the best quiet move behind sacrifices, the
 * master book, the players' rating), and a sample of their moves to explain.
 *
 * Games are split by a hash of their address into train (60%), val (20%) and test (20%), so a
 * game is never used both to tune a rule and to judge it (the owner's no-tailoring rule).
 */
import { readFileSync } from "node:fs";
import openings from "@/data/openings.json";
import type { Searcher } from "../deep/deep";
import { makeBook, type OpeningBook } from "../review/book";
import type { ClassifiedMove } from "../review/classify";
import { DEFAULT_REVIEW_DEPTH, REVIEW_DEPTHS, VERIFY_EXTRA } from "../review/depths";
import { readMasters } from "../review/masters";
import { parseGame } from "../review/pgn";
import { analysePositions, classifyGame, criticalPositions, quietSearchPositions, searchQuietMoves } from "../review/review";
import { hash } from "./store";

export type Split = "train" | "val" | "test";

export interface LabGame {
  id: string;
  pgn: string;
  /** rapid, blitz, daily… */
  tc: string;
  /** Where it came from (file name). */
  src: string;
  /** Average rating of the two players, if known. */
  rating?: number;
  /** When it ended (Unix seconds), if known. */
  end?: number;
}

export interface Sample {
  id: string;
  game: string;
  split: Split;
  ply: number;
  tc: string;
  rating?: number;
  cm: ClassifiedMove;
  prev?: ClassifiedMove;
}

export function splitOf(gameId: string): Split {
  const h = parseInt(hash(gameId, 7).slice(-4), 16) % 10;
  return h < 6 ? "train" : h < 8 ? "val" : "test";
}

/** Games from fetch-games.mjs files (arrays) or fetch-corpus.mjs files (JSON lines), bullet left out. */
export function loadGames(files: string[]): LabGame[] {
  const out: LabGame[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    const rows: Record<string, unknown>[] = f.endsWith(".jsonl") ? text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : JSON.parse(text);
    for (const r of rows) {
      const pgn = r.pgn as string | undefined;
      const url = r.url as string | undefined;
      const tc = (r.time_class ?? r.tc ?? "") as string;
      if (!pgn || !url || tc === "bullet" || seen.has(url)) continue;
      seen.add(url);
      const w = (r.white as { rating?: number } | undefined)?.rating ?? (r.w as number | undefined);
      const b = (r.black as { rating?: number } | undefined)?.rating ?? (r.b as number | undefined);
      const end = (r.end_time ?? r.end ?? 0) as number;
      out.push({ id: url, pgn, tc, src: f.split("/").pop()!, rating: w && b ? Math.round((w + b) / 2) : undefined, end });
    }
  }
  // Newest first: the eval reports' cached searches cover the newest games.
  return out.sort((a, b) => (b.end ?? 0) - (a.end ?? 0));
}

let bookPromise: Promise<OpeningBook> | null = null;
export function labBook(): Promise<OpeningBook> {
  bookPromise ??= (async () => {
    const bin = readFileSync("public/data/masters-book.bin.gz");
    const masters = await readMasters(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
    return makeBook(openings as never, masters);
  })();
  return bookPromise;
}

const RARE = ["brilliant", "great", "miss", "blunder", "mistake"];

/** Which moves of a reviewed game to explain: every tactical label, some inaccuracies, a sample of good moves. */
export function pickMoves(moves: ClassifiedMove[], gameId: string, cap = 16): number[] {
  const rare: number[] = [];
  const inacc: number[] = [];
  const good: number[] = [];
  moves.forEach((m, i) => {
    const h = parseInt(hash(`${gameId}#${i}`, 3).slice(-3), 16);
    if (RARE.includes(m.cls)) rare.push(i);
    else if (m.cls === "inaccuracy" && h % 2 === 0) inacc.push(i);
    else if (["best", "excellent", "good"].includes(m.cls) && h % 5 === 0) good.push(i);
  });
  return [...rare, ...inacc, ...good].slice(0, cap).sort((a, b) => a - b);
}

/** Reviews a game the way the site does and returns the samples picked from it. */
export async function reviewGame(g: LabGame, searchers: Searcher[], depth = REVIEW_DEPTHS[DEFAULT_REVIEW_DEPTH].depth): Promise<Sample[]> {
  const game = parseGame(g.pgn);
  const book = await labBook();
  const verify = depth + VERIFY_EXTRA;
  const first = await analysePositions(game, searchers, { depth });
  const crit = criticalPositions(classifyGame(game, first, book), first, verify);
  let positions = crit.length ? await analysePositions(game, searchers, { depth: verify, indices: crit, existing: first }) : first;
  const quiet = quietSearchPositions(game, classifyGame(game, positions, book), positions);
  if (quiet.length) positions = await searchQuietMoves(game, positions, quiet, searchers, { depth: verify });
  const r = classifyGame(game, positions, book);
  const split = splitOf(g.id);
  return pickMoves(r.moves, g.id).map((i) => ({
    id: `${g.id}#${i + 1}`,
    game: g.id,
    split,
    ply: i + 1,
    tc: g.tc,
    rating: g.rating,
    cm: r.moves[i],
    prev: i > 0 ? r.moves[i - 1] : undefined,
  }));
}
