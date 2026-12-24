import "server-only";

/**
 * The game the home page replays: picked by a rule from the published reviews (/games), never
 * by hand, and shown through one move of every label it has.
 *
 * The game: the one with the most different labels; among those, a classical over-the-board game
 * before rapid, blitz or online ones, a decisive one before a draw, then the stronger players,
 * then the shorter game. The moves: one per label, by the rules in `pickOne`, with the sentence
 * the review writes for it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import openings from "@/data/openings.json";
import type { PreviewGame, PreviewMoment } from "../content/preview";
import { displayName, type GameRecord } from "../content/games";
import { makeBook, type OpeningBook } from "../review/book";
import { expectedScore, type ClassifiedMove, type MoveClass } from "../review/classify";
import { explainReviewMove } from "../review/explain";
import { readMasters } from "../review/masters";
import { parseGame } from "../review/pgn";
import { classifyGame } from "../review/review";
import { unpackReview } from "../review/share";
import { allGames } from "./content";

/** The usual starting position's pieces (a FEN's first field). */
const INITIAL = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR";

/** How many games, best first, are tried. */
const TRIES = 12;

let cached: Promise<PreviewGame | null> | null = null;

export function heroGame(): Promise<PreviewGame | null> {
  cached ??= pick();
  return cached;
}

const elo = (s?: string) => Number(s) || 0;

/** The rule above, as a sort. */
function ranked(games: GameRecord[]): GameRecord[] {
  const key = (g: GameRecord) => ({
    labels: new Set(g.labels).size,
    classical: g.source.kind === "broadcast" && g.source.speed === "standard" ? 1 : 0,
    decisive: g.summary.result === "1-0" || g.summary.result === "0-1" ? 1 : 0,
    rating: (elo(g.summary.whiteElo) + elo(g.summary.blackElo)) / 2,
    plies: g.labels.length,
  });
  return games
    .map((g) => ({ g, k: key(g) }))
    .sort((a, b) => b.k.labels - a.k.labels || b.k.classical - a.k.classical || b.k.decisive - a.k.decisive || b.k.rating - a.k.rating || a.k.plies - b.k.plies)
    .map((x) => x.g);
}

async function pick(): Promise<PreviewGame | null> {
  const games = allGames().filter((g) => g.labels?.length);
  const book = await openingBook();
  for (const g of ranked(games).slice(0, TRIES)) {
    const game = await build(g, book);
    if (game) return game;
  }
  return null;
}

/** The book the reviews used: the named lines and, when its file is there, the master book. */
async function openingBook(): Promise<OpeningBook> {
  let masters = null;
  try {
    const bin = readFileSync(join(process.cwd(), "public/data/masters-book.bin.gz"));
    masters = await readMasters(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
  } catch {
    // Theory is then the named lines only: moves whose label changes are left out below.
  }
  return makeBook(openings as never, masters);
}

const piece = (m: ClassifiedMove) => /^[NBRQ]/.test(m.move.san);
const capture = (m: ClassifiedMove) => m.move.san.includes("x");
const check = (m: ClassifiedMove) => /[+#]/.test(m.move.san);

/**
 * The move shown for a label: where theory ends for Book; the costliest for an error; a
 * sacrifice that isn't a capture for Brilliant; the first for Great and Forced; for the other
 * good labels, a piece move with a check or a capture before a quiet one.
 */
function pickOne(cls: MoveClass, moves: ClassifiedMove[]): ClassifiedMove {
  if (cls === "book") return moves[moves.length - 1];
  if (cls === "inaccuracy" || cls === "mistake" || cls === "miss" || cls === "blunder") return moves.reduce((a, b) => (b.loss > a.loss ? b : a));
  if (cls === "brilliant") return moves.find((m) => !capture(m)) ?? moves[0];
  if (cls === "forced" || cls === "great") return moves[0];
  const score = (m: ClassifiedMove) => (check(m) ? 2 : 0) + (piece(m) ? 1 : 0) + (capture(m) ? 1 : 0);
  return moves.reduce((a, b) => (score(b) > score(a) ? b : a));
}

async function build(g: GameRecord, book: OpeningBook): Promise<PreviewGame | null> {
  const review = await unpackReview(g.data);
  if (!review) return null;
  let parsed;
  try {
    parsed = parseGame(g.pgn);
  } catch {
    return null;
  }
  const moves = parsed.moves;
  const classified = classifyGame(parsed, review.positions, book).moves;

  // One move per label the game's page gives, counting only moves labelled the same way here.
  const byClass = new Map<MoveClass, ClassifiedMove[]>();
  classified.forEach((c, i) => {
    if (c.cls === g.labels[i]) byClass.set(c.cls, [...(byClass.get(c.cls) ?? []), c]);
  });
  if (byClass.size < new Set(g.labels).size) return null;

  const chosen = [...byClass].map(([cls, list]) => pickOne(cls, list)).sort((a, b) => a.move.ply - b.move.ply);
  const moments: PreviewMoment[] = chosen.map((c) => {
    const m = c.move;
    const story = explainReviewMove(c, classified[m.ply - 2]);
    return {
      ply: m.ply,
      name: `${m.moveNumber}${m.color === "w" ? "." : "…"}${m.san}`,
      cls: c.cls,
      headline: story.headline,
      points: story.points.slice(0, 2).map((p) => p.text),
      fen: m.fenAfter,
      from: m.from,
      to: m.to,
    };
  });

  // White's winning chances, carried over any position the review has no search for.
  let last = 50;
  const curve = review.positions.slice(0, moves.length + 1).map((pa) => (last = pa ? Math.round(expectedScore(pa.eval, "w") * 100) : last));

  const s = g.summary;
  const start = moves[0]?.fenBefore;
  return {
    slug: g.slug,
    white: displayName(g.white),
    black: displayName(g.black),
    ...(s.whiteElo ? { whiteElo: s.whiteElo } : {}),
    ...(s.blackElo ? { blackElo: s.blackElo } : {}),
    result: s.result,
    opening: g.opening?.name ?? s.opening ?? null,
    accuracy: { w: s.accuracy.w ?? null, b: s.accuracy.b ?? null },
    as: g.as,
    curve,
    moves: moves.map((m) => m.uci).join(" "),
    ...(start && start.split(" ")[0] !== INITIAL ? { start } : {}),
    moments,
    first: Math.max(0, moments.findIndex((m) => m.cls === "brilliant")),
  };
}
