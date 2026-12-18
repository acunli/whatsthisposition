/**
 * The critic: grades a move card the way a strict coach with a stronger engine would. It turns
 * "is this explanation good?" into numbers the lab can optimise, on five questions:
 *
 *  - truth: does every concrete claim hold up against the referee (a deeper engine)? Material
 *    won, threats, mates, threats stopped or ignored, "X is weaker", forks that win nothing;
 *  - cause (for errors): does "What goes wrong" name what the move actually loses, at its size?
 *    For good moves, relevance instead: does what the headline says happen in the referee's line?
 *  - specificity: concrete pieces, squares and moves rather than fallbacks, mobility counts or
 *    "N points of material";
 *  - contrast: why not the next best (when it is clearly worse), or what the better move does;
 *  - style and length: broken wording, repeats, sentences too long, a wall of text.
 *
 * Every finding is an `Issue` with a code, so the worst rules can be found and fixed in general
 * terms. Nothing here knows about a particular game.
 */
import { Chess } from "chess.js";
import { attacksFrom } from "../chess/board";
import { placementFromFen } from "../chess/fen";
import { other, type Color, type Square } from "../chess/types";
import { evalFor, type Evaluation } from "../engine/score";
import { kingZone } from "../reason/geometry";
import { netCaptures } from "../reason/ideas";
import { nullMove } from "../reason/reason";
import type { Idea } from "../reason/types";
import { isBad } from "../review/classify";
import type { CardLine } from "../review/card";
import { buildVariation, type VariationMove } from "../variation";
import type { Sample } from "./dataset";
import type { Explained } from "./generate";
import type { Referee } from "./referee";

export type Dim = "truth" | "cause" | "specificity" | "contrast" | "style" | "brevity";
export const DIMS: Dim[] = ["truth", "cause", "specificity", "contrast", "style", "brevity"];

export interface Issue {
  code: string;
  /** 3: false or misleading claim; 2: the point is missing; 1: wording. */
  sev: 1 | 2 | 3;
  text: string;
  detail: string;
}

export interface Grade {
  id: string;
  cls: string;
  score: number;
  dims: Record<Dim, number | null>;
  claims: number;
  falseClaims: number;
  words: number;
  issues: Issue[];
  /** Per-idea verdicts for the headline ideas (training data for the idea ranker). */
  ideas: { kind: string; weight: number; of: "played" | "better"; realized: boolean | null; rank: number }[];
}

/** The default reward: how much each dimension counts, and the cost of each false claim. */
export interface RewardWeights {
  dims: Record<Dim, number>;
  falsePenalty: number;
}

export const DEFAULT_REWARD: RewardWeights = {
  dims: { truth: 0.3, cause: 0.25, specificity: 0.15, contrast: 0.15, style: 0.1, brevity: 0.05 },
  falsePenalty: 8,
};

const clamp = (n: number) => Math.max(-3000, Math.min(3000, n));
const cpFor = (e: Evaluation, c: Color) => clamp(evalFor(e, c));
const isMateFor = (e: Evaluation | undefined, c: Color) => !!e && e.kind === "mate" && e.winner === c;

// ---- Reading claims out of sentences --------------------------------------------------------

const COUNTS: Record<string, number> = { a: 1, an: 1, the: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };
const VALUES: Record<string, number> = { pawn: 1, knight: 3, bishop: 3, piece: 3, rook: 5, queen: 9, exchange: 2 };
const ITEM = /^(?:(\d+) points of material|a queen's worth|(a|an|the|one|two|three|four|five|six|seven|eight|\d+) (?:minor )?(pawn|knight|bishop|piece|rook|queen|exchange)(?:e?s)?)/;

/** A list of material: "a rook, a knight and two pawns", "the exchange plus a pawn" → its value and length. */
function wordsMatch(s: string): { v: number; len: number } | null {
  let v = 0;
  let at = 0;
  for (;;) {
    const m = s.slice(at).match(ITEM);
    if (!m) break;
    v += m[1] ? Number(m[1]) : m[0].startsWith("a queen's") ? 9 : (COUNTS[m[2]] ?? Number(m[2])) * VALUES[m[3]];
    at += m[0].length;
    const sep = s.slice(at).match(/^(?:, | and | plus )/);
    if (!sep || !ITEM.test(s.slice(at + sep[0].length))) break;
    at += sep[0].length;
  }
  return at ? { v, len: at } : null;
}
/** A material phrase, net: "the queen and two pawns for a rook" → 6. */
function wordsValue(s: string): number | null {
  const head = wordsMatch(s);
  if (head === null) return null;
  const forM = s.slice(head.len).match(/^ for (.+)$/);
  return head.v - (forM ? (wordsMatch(forM[1])?.v ?? 0) : 0);
}

/** "wins the queen for a rook and a bishop" → 1, "winning a pawn" → 1, "comes out a piece up" → 3. */
export function parseGain(text: string): number | null {
  const m = text.match(/\b(?:wins|winning|win)\s+(.+)$/i);
  if (m) {
    return wordsValue(m[1].toLowerCase());
  }
  const up = text.match(/comes out (?:ahead by )?(.+?)(?: up\b| \(|\.|$)/i);
  if (up) return wordsValue(up[1].toLowerCase());
  return null;
}

const mentionsMate = (t: string) => /\bmate\b|checkmate/i.test(t);

// ---- Line facts ---------------------------------------------------------------------------

/** What `who` captures, net, along `pv` from `fen`, to a settled point. */
const swingOn = (fen: string, pv: string[], who: Color) => netCaptures(fen, pv, who, 12, 4).swing;

/** The referee's continuation after `fixed` moves from `root`, as variation moves (fixed ones first). */
async function refMoves(ref: Referee, root: string, fixed: string[], n = 12): Promise<{ moves: VariationMove[]; eval?: Evaluation } | null> {
  const r = await ref.after(root, fixed);
  if (!r) return null;
  return { moves: buildVariation(root, r.pv, n).moves, eval: r.line?.eval };
}

// ---- Claims ---------------------------------------------------------------------------------

interface Ctx {
  s: Sample;
  me: Color;
  them: Color;
  ref: Referee;
  issues: Issue[];
  claims: number;
  falseClaims: number;
}

function flag(c: Ctx, code: string, sev: Issue["sev"], text: string, detail: string) {
  c.issues.push({ code, sev, text, detail });
  if (sev === 3) c.falseClaims++;
}

/** "X wins A": along the referee's line after `fixed` from `root`, does `gainer` come out with about A? */
async function checkMaterial(c: Ctx, text: string, gainer: Color, amount: number, root: string, fixed: string[], code: string) {
  c.claims++;
  const r = await refMoves(c.ref, root, fixed);
  if (!r) return;
  const pv = r.moves.map((m) => m.uci);
  const got = swingOn(root, pv, gainer);
  const ev = r.eval ? cpFor(r.eval, gainer) : -Infinity;
  if (got >= amount - 1 || isMateFor(r.eval, gainer)) return;
  if (ev >= Math.min(amount, 9) * 70 && got >= 1) return;
  // Decisively winning for the gainer: the material is most likely just past the referee's horizon.
  if (ev >= Math.max(300, amount * 100)) return;
  flag(c, code, 3, text, `claims ${amount} point(s) for ${gainer}; the referee's line gives ${got}${r.eval ? ` (eval ${cpFor(r.eval, gainer)} cp for them)` : ""}`);
}

/** "…with mate": is it mate for `winner` in the referee's line after `fixed`? */
async function checkMate(c: Ctx, text: string, winner: Color, root: string, fixed: string[], code: string) {
  c.claims++;
  const r = await refMoves(c.ref, root, fixed);
  if (!r || isMateFor(r.eval, winner)) return;
  const big = r.eval ? cpFor(r.eval, winner) >= 500 : false;
  flag(c, code, big ? 2 : 3, text, `claims mate for ${winner}; referee: ${r.eval ? `${cpFor(r.eval, winner)} cp` : "no line"}`);
}

/**
 * Does the threat `t` (UCI) still work for `them` after the move: played now, does it still win
 * what it threatened (`claimed` points, or mate)? Null when it can't be played any more.
 */
async function threatWorks(c: Ctx, t: string, claimed: number | null, mates: boolean): Promise<boolean | null> {
  const fenAfter = c.s.cm.move.fenAfter;
  if (!buildVariation(fenAfter, [t], 1).moves.length) return null;
  const forced = await c.ref.forced(fenAfter, t);
  if (!forced) return null;
  if (isMateFor(forced.eval, c.them)) return true;
  if (mates) return false;
  const need = claimed === null ? 1 : claimed >= 3 ? 2 : 1;
  return swingOn(fenAfter, forced.pv, c.them) >= need;
}

async function checkIdea(c: Ctx, text: string, i: Idea, of: "played" | "better") {
  const m = c.s.cm.move;
  const uci = of === "played" ? m.uci : c.s.cm.bestUci!;
  if (i.kind === "material" && /\bwins\b/.test(i.phrase)) {
    const a = parseGain(i.phrase);
    if (a !== null && a >= 1) await checkMaterial(c, text, c.me, a, m.fenBefore, [uci], "false-material");
  } else if (i.kind === "threat" && i.line) {
    const t = i.line.pv[0];
    c.claims++;
    const after = await c.ref.after(i.line.fen, [t]);
    const base = of === "played" ? await c.ref.line(m.fenAfter) : null;
    if (after?.line) {
      const mates = isMateFor(after.line.eval, c.me);
      if (mentionsMate(i.phrase) && !mates) flag(c, "false-mate-threat", 3, text, `threat ${t} is not mate for the referee`);
      else if (!mates) {
        const gain = base ? cpFor(after.line.eval, c.me) - cpFor(base.eval, c.me) : 999;
        const mat = swingOn(i.line.fen, after.pv, c.me);
        if (gain < 100 && mat < 1) flag(c, "false-threat", 3, text, `threat ${t}: referee gain ${gain} cp, material ${mat}`);
        else {
          const a = parseGain(i.phrase);
          if (a !== null && mat < a - 1 && gain < a * 70) flag(c, "overstated-threat", 2, text, `threat ${t} claims ${a}, referee line wins ${mat}`);
        }
      }
    }
  } else if (i.kind === "parry" && i.line && of === "played") {
    c.claims++;
    const works = await threatWorks(c, i.line.pv[0], parseGain(i.text), mentionsMate(i.text));
    if (works) flag(c, "false-parry", 3, text, `says the move stops ${i.line.pv[0]}, but the referee says it still works`);
  } else if ((i.kind === "fork" || (i.kind === "restrict" && i.phrase.startsWith("traps"))) && !isBad(c.s.cm.cls)) {
    c.claims++;
    const r = await refMoves(c.ref, m.fenBefore, [uci]);
    if (r) {
      const got = swingOn(m.fenBefore, r.moves.map((x) => x.uci), c.me);
      if (got < 1 && !isMateFor(r.eval, c.me)) flag(c, i.kind === "fork" ? "empty-fork" : "empty-trap", 2, text, `the referee's line wins nothing (${got})`);
    }
  }
}

/**
 * "…answers 12.O-O, threatening Nxe4, winning a knight": if the side that just replied could move
 * again from `afterReply`, would `san` win what it says? Checked with a null move, like the threat
 * probes themselves.
 */
async function checkReplyThreat(c: Ctx, text: string, afterReply: string, threatener: Color, code: string) {
  const m = text.match(/threatening …?([^,\s.]+)(?:, (winning [^,.]+|with mate[^,.]*))?/);
  if (!m) return;
  const nf = nullMove(afterReply);
  if (!nf) return;
  let uci: string | null = null;
  try {
    uci = new Chess(nf).moves({ verbose: true }).find((x) => x.san === m[1])?.lan ?? null;
  } catch {
    uci = null;
  }
  if (!uci) return;
  c.claims++;
  const r = await refMoves(c.ref, nf, [uci]);
  const base = await c.ref.line(afterReply);
  if (!r || !base) return;
  if (isMateFor(r.eval, threatener)) return;
  if (m[2]?.startsWith("with mate")) {
    flag(c, code, 3, text, `threat ${m[1]} is not mate for the referee`);
    return;
  }
  const claimed = m[2] ? (parseGain(m[2]) ?? 1) : 1;
  const got = swingOn(nf, r.moves.map((x) => x.uci), threatener);
  const gain = r.eval ? cpFor(r.eval, threatener) - cpFor(base.eval, threatener) : 0;
  if (got >= Math.max(1, claimed - 1) || gain >= Math.max(150, claimed * 80)) return;
  flag(c, code, 3, text, `threat ${m[1]} claims ${claimed}; referee: material ${got}, gain ${gain} cp`);
}

// ---- Relevance: does what the headline promises happen in the referee's line? -------------------

function squaresOf(i: Idea): Square[] {
  return [...i.marks.squares.map((s) => s.sq), ...i.marks.arrows.map((a) => a.to)];
}

/** Did the idea come true in the line after the move (opponent first)? Null when the kind can't be judged. */
export function realized(i: Idea, after: VariationMove[], me: Color): boolean | null {
  const mine = after.filter((x) => x.color === me);
  const within = (n: number) => after.slice(0, n);
  switch (i.kind) {
    case "prepare": {
      const san = i.phrase.match(/(?:prepares|lever) …?([A-Za-z0-9+#=-]+)/)?.[1]?.replace(/[+#]$/, "");
      if (!san) return null;
      return mine.slice(0, 3).some((x) => x.san.replace(/[+#]$/, "") === san || x.to === san);
    }
    case "line": {
      const f = i.marks.bands?.find((b) => b.kind === "file")?.index;
      if (f === undefined) return null;
      return within(8).some((x) => x.from.charCodeAt(0) - 97 === f || x.to.charCodeAt(0) - 97 === f);
    }
    case "attack":
    case "pin":
    case "skewer":
    case "defender": {
      const t = squaresOf(i);
      if (!t.length) return null;
      return within(6).some((x) => t.includes(x.from) || t.includes(x.to) || (x.color !== me && attacksFrom(placementFromFen(x.fenAfter), x.to).some((s) => t.includes(s))));
    }
    case "pawn-break":
      return within(6).some((x) => !!x.captured && x.piece === "p");
    case "king-attack": {
      const k = Object.entries(placementFromFen(after[0]?.fenBefore ?? "8/8/8/8/8/8/8/8 w - - 0 1")).find(([, p]) => p?.type === "k" && p.color !== me)?.[0] as Square | undefined;
      const zone = k ? kingZone(k) : [];
      return mine.slice(0, 4).some((x) => x.isCheck || (!!x.captured && zone.includes(x.to)));
    }
    case "outpost": {
      const sq = i.marks.squares[0]?.sq;
      if (!sq || after.length < 6) return null;
      return !within(6).some((x) => x.from === sq || x.to === sq);
    }
    case "passed": {
      const sq = i.marks.squares[0]?.sq ?? i.marks.arrows[0]?.to;
      if (!sq) return null;
      return !within(6).some((x) => x.to === sq && x.color !== me);
    }
    default:
      return null;
  }
}

// ---- Wording ---------------------------------------------------------------------------------

const FALLBACK = [
  /is a quiet move: its point shows up/,
  /^A quiet move: its point shows up/,
  /is the engine's top choice\.$/,
  /sets up a sequence/,
];

function styleIssues(lines: CardLine[], issues: Issue[]) {
  const seen = new Map<string, number>();
  for (const l of lines) {
    const t = l.text;
    const words = t.split(/\s+/).filter(Boolean);
    if (/\s{2,}|\s[,.;:]|[,.;:]{2,}|\.\s*\.|,\./.test(t.replace(/\.\.\./g, "…"))) issues.push({ code: "punctuation", sev: 1, text: t, detail: "doubled spaces or punctuation" });
    const rep = t.match(/\b([a-z]{2,})\s+\1\b/);
    if (rep) issues.push({ code: "repeated-word", sev: 1, text: t, detail: `"${rep[1]} ${rep[1]}"` });
    if (/(^|[.:;]\s+)(white|black)\b/.test(t)) issues.push({ code: "capitalisation", sev: 1, text: t, detail: "a side's name starts a sentence in lower case" });
    if ((t.match(/\(/g) ?? []).length !== (t.match(/\)/g) ?? []).length) issues.push({ code: "parentheses", sev: 1, text: t, detail: "unbalanced parentheses" });
    if (!/[.!?)…]$/.test(t.trim())) issues.push({ code: "no-full-stop", sev: 1, text: t, detail: "sentence doesn't end" });
    const sentences = t.split(/(?<=[.!?])\s+(?=[A-Z])/);
    const longest = Math.max(...sentences.map((x) => x.split(/\s+/).length));
    if (longest > (l.source.kind === "headline" ? 32 : 40)) issues.push({ code: "long-sentence", sev: 1, text: t, detail: `${longest} words in one sentence` });
    if (/usable squares?/.test(t)) issues.push({ code: "mobility-count", sev: 2, text: t, detail: "mobility counts as a reason (the owner rejects these)" });
    if (/\d+ points of material/.test(t)) issues.push({ code: "points-of-material", sev: 1, text: t, detail: "material as a points total" });
    if (/threatens [^,]+, winning [^,]+, picking it up with/.test(t)) issues.push({ code: "threat-inherits-pickup", sev: 1, text: t, detail: "a threat phrase carries the line's 'picking it up with' clause" });
    const up = t.match(/comes out .+? up \(([-+]?\d+\.\d+)\)/);
    if (up && Math.abs(Number(up[1])) < 0.5) issues.push({ code: "material-vs-eval", sev: 2, text: t, detail: `material up but the engine says ${up[1]}: compensation isn't explained` });
    if (words.length < 3 && l.source.kind !== "headline") issues.push({ code: "too-short", sev: 1, text: t, detail: "fragment" });
    const k = t.toLowerCase().replace(/[^a-z0-9 ]/g, "").split(" ").slice(0, 7).join(" ");
    if (seen.has(k)) issues.push({ code: "repeats", sev: 1, text: t, detail: "the card says this twice" });
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
}

// ---- Grading ----------------------------------------------------------------------------------

export async function grade(s: Sample, e: Explained, ref: Referee, w: RewardWeights = DEFAULT_REWARD): Promise<Grade> {
  const cm = s.cm;
  const m = cm.move;
  const me = m.color;
  const them = other(me);
  const c: Ctx = { s, me, them, ref, issues: [], claims: 0, falseClaims: 0 };
  const card = e.card;
  const bad = isBad(cm.cls);
  const p = e.reasoning.played;
  const b = e.reasoning.better;

  // Truth: every concrete claim on the card.
  for (const l of card) {
    const src = l.source;
    if (src.kind === "idea") await checkIdea(c, l.text, src.idea, src.of);
    else if (src.kind === "refutation") {
      if (/threatening/.test(l.text) && l.line) {
        const v = buildVariation(l.line.fen, l.line.pv.slice(0, 1), 1).moves[0];
        if (v) await checkReplyThreat(c, l.text, v.fenAfter, them, "false-reply-threat");
      } else {
        const a = parseGain(l.text);
        if (a !== null && a >= 1) await checkMaterial(c, l.text, them, a, m.fenBefore, [m.uci], "false-refutation");
      }
    } else if (src.kind === "threat" && l.line) {
      c.claims++;
      const works = await threatWorks(c, l.line.pv[0], parseGain(l.text), mentionsMate(l.text));
      if (works === false) flag(c, "false-ignored-threat", 3, l.text, `says the threat ${l.line.pv[0]} is ignored, but the referee says it doesn't work`);
    } else if (src.kind === "alternative" && l.line) {
      const alt = l.line.pv[0];
      c.claims++;
      const [refAlt, refPlayed] = [await ref.forced(m.fenBefore, alt), await ref.forced(m.fenBefore, m.uci)];
      if (refAlt && refPlayed) {
        const d = cpFor(refPlayed.eval, me) - cpFor(refAlt.eval, me);
        if (/is weaker/.test(l.text) && d < 15) flag(c, "false-alternative", 3, l.text, `says ${alt} is weaker; referee: played ${cpFor(refPlayed.eval, me)}, ${alt} ${cpFor(refAlt.eval, me)}`);
        if (/about as good/.test(l.text) && Math.abs(d) > 80) flag(c, "alternative-not-equal", 2, l.text, `says about as good; referee differs by ${d} cp`);
      }
      if (/threatening/.test(l.text)) {
        const v = buildVariation(m.fenBefore, l.line.pv.slice(0, 2), 2).moves;
        if (v.length === 2) await checkReplyThreat(c, l.text, v[1].fenAfter, them, "false-reply-threat");
      } else {
        const a = parseGain(l.text);
        if (a !== null && a >= 1 && /answers/.test(l.text)) await checkMaterial(c, l.text, them, a, m.fenBefore, [alt], "false-alternative-reply");
      }
    } else if (src.kind === "line") {
      const uci = src.of === "played" ? m.uci : cm.bestUci;
      const up = l.text.match(/(White|Black) (comes out (?:ahead by )?(.+?)(?: up)? \(|is (?:behind by )?(.+?)(?: down)? \()/);
      if (up && uci) {
        const who: Color = up[1] === "White" ? "w" : "b";
        const a = wordsValue((up[3] ?? up[4] ?? "").toLowerCase());
        if (a !== null && a >= 2) await checkMaterial(c, l.text, up[2].startsWith("comes") ? who : other(who), a, m.fenBefore, [uci], "false-line-material");
      }
    } else if (src.kind === "headline" && cm.cls === "miss" && cm.bestUci) {
      if (/which wins material/.test(l.text)) await checkMaterial(c, l.text, me, 2, m.fenBefore, [cm.bestUci], "false-missed-material");
      if (/misses a forced mate/.test(l.text)) await checkMate(c, l.text, me, m.fenBefore, [cm.bestUci], "false-missed-mate");
    }
    if (src.kind === "headline" && /It allows mate/.test(l.text)) await checkMate(c, l.text, them, m.fenBefore, [m.uci], "false-allows-mate");
  }
  const truthIssues = c.issues.filter((i) => /^(false|empty|overstated)-|^alternative-not-equal$/.test(i.code)).length;
  const truth = c.claims ? Math.max(0, 1 - truthIssues / c.claims) : 1;

  // Cause (errors) or relevance (good moves).
  let cause: number | null = null;
  const ideaVerdicts: Grade["ideas"] = [];
  const headIdeas = (r: typeof p, of: "played" | "better") => {
    if (!r) return [];
    const good = r.ideas.filter((i) => i.tone !== "danger");
    return good.slice(0, 3).map((i, rank) => ({ i, rank, of }));
  };
  if (bad && p) {
    const refBest = await ref.line(m.fenBefore);
    const refPlayed = await ref.line(m.fenAfter);
    const wrong = card.filter((l) => l.section === "What goes wrong" || l.source.kind === "headline");
    const wrongText = wrong.map((l) => l.text).join(" ");
    if (refPlayed) {
      const pv = [m.uci, ...refPlayed.pv];
      const lost = swingOn(m.fenBefore, pv, them);
      const bestWins = refBest ? swingOn(m.fenBefore, refBest.pv, me) : 0;
      const claimed = Math.max(0, ...wrong.filter((l) => l.source.kind !== "headline").map((l) => parseGain(l.text) ?? 0));
      if (isMateFor(refPlayed.eval, them)) {
        cause = mentionsMate(wrongText) ? 1 : 0;
        if (!cause) flag(c, "mate-unnamed", 2, card[0].text, "the move allows mate and the card doesn't say so");
      } else if (lost >= 2) {
        cause = claimed >= lost - 1 ? 1 : claimed > 0 ? 0.5 : 0;
        if (cause < 1) flag(c, "loss-unnamed", 2, wrong.map((l) => l.text).join(" | "), `the move loses ${lost} point(s) of material; the card names ${claimed}`);
      } else if (cm.cls === "miss" && (bestWins >= 2 || isMateFor(refBest?.eval, me))) {
        const named = b && (/\bwins\b|mate|fork|pin|skewer|traps/.test(b.headline) || b.ideas.some((i) => ["material", "mate", "fork", "threat"].includes(i.kind)));
        cause = named ? 1 : 0.4;
        if (!named) flag(c, "missed-win-unnamed", 2, b?.headline ?? card[0].text, `the better move wins ${bestWins}; its explanation doesn't say how`);
      } else {
        const reason = p.refutation && /,/.test(p.refutation.text);
        const other = card.some((l) => l.section === "What goes wrong" && l.source.kind !== "refutation");
        cause = reason || other ? 1 : 0.3;
        if (cause < 1) flag(c, "why-unclear", 2, p.refutation?.text ?? card[0].text, "the card names the reply but not what it does");
      }
    }
    for (const h of headIdeas(b, "better")) {
      const after = await refMoves(ref, m.fenBefore, [cm.bestUci!]);
      ideaVerdicts.push({ kind: h.i.kind, weight: h.i.weight, of: "better", realized: after ? realized(h.i, after.moves.slice(1), me) : null, rank: h.rank });
    }
  } else if (p) {
    const after = await refMoves(ref, m.fenBefore, [m.uci]);
    const shown = headIdeas(p, "played");
    const vs = shown.map((h) => ({ kind: h.i.kind, weight: h.i.weight, of: "played" as const, realized: after ? realized(h.i, after.moves.slice(1), me) : null, rank: h.rank }));
    ideaVerdicts.push(...vs);
    const judged = vs.filter((v) => v.realized !== null && v.rank < 2);
    if (judged.length) {
      cause = judged.filter((v) => v.realized).length / judged.length;
      for (const v of judged.filter((x) => !x.realized)) flag(c, `unrealized-${v.kind}`, 1, p.headline, `the headline's ${v.kind} idea doesn't happen in the referee's line`);
    }
  }

  // Specificity.
  let spec = 1;
  const head = card[0]?.text ?? "";
  if (FALLBACK.some((re) => re.test(head))) {
    spec -= 0.6;
    flag(c, "fallback-headline", 2, head, "the headline says nothing concrete");
  }
  if (bad && b && FALLBACK.some((re) => re.test(b.headline))) {
    spec -= 0.3;
    flag(c, "fallback-better", 2, b.headline, "the better move's explanation is a fallback");
  }
  if (!bad && p && !p.ideas.some((i) => i.tone !== "danger" && i.weight >= 10)) spec -= 0.2;
  if (card.some((l) => /usable squares?|points of material/.test(l.text))) spec -= 0.2;
  if (!/[a-h][1-8]|[KQRBN][a-h]?x?[a-h][1-8]|king|queen|rook|bishop|knight|pawn/.test(head)) spec -= 0.2;

  // Contrast.
  let contrast: number | null = null;
  if (!bad && cm.bestUci === m.uci && cm.cls !== "book") {
    const two = await ref.lines(m.fenBefore, 2);
    if (two.length === 2 && cpFor(two[0].eval, me) - cpFor(two[1].eval, me) >= 50) {
      const alt = card.find((l) => l.source.kind === "alternative");
      contrast = !alt ? 0 : /answers .+?, /.test(alt.text) ? 1 : 0.5;
      if (contrast < 1) flag(c, alt ? "why-not-thin" : "why-not-missing", 2, alt?.text ?? head, "the next best is clearly worse and the card doesn't say why");
    }
  } else if (bad) {
    contrast = !b ? 0 : FALLBACK.some((re) => re.test(b.headline)) ? 0.3 : b.ideas.some((i) => i.tone !== "danger" && i.weight >= 10) ? 1 : 0.6;
  }

  // Style and length.
  styleIssues(card, c.issues);
  const styleCount = c.issues.filter((i) => i.sev === 1 && !i.code.startsWith("unrealized")).length;
  const style = Math.max(0, 1 - 0.25 * styleCount);
  const words = card.reduce((n, l) => n + l.text.split(/\s+/).length, 0);
  const budget = bad ? 150 : cm.cls === "brilliant" ? 220 : 110;
  const brevity = words <= budget ? 1 : Math.max(0, 1 - (words - budget) / budget);

  const dims: Record<Dim, number | null> = { truth, cause, specificity: Math.max(0, spec), contrast, style, brevity };
  const score = reward(dims, c.falseClaims, w);
  return { id: s.id, cls: cm.cls, score, dims, claims: c.claims, falseClaims: c.falseClaims, words, issues: c.issues, ideas: ideaVerdicts };
}

/** The scalar reward: a weighted mean of the dimensions that apply, minus a cost per false claim. */
export function reward(dims: Record<Dim, number | null>, falseClaims: number, w: RewardWeights = DEFAULT_REWARD): number {
  let sum = 0;
  let tot = 0;
  for (const d of DIMS) {
    const v = dims[d];
    if (v === null) continue;
    sum += w.dims[d] * v;
    tot += w.dims[d];
  }
  return Math.max(0, Math.min(100, (100 * sum) / (tot || 1) - w.falsePenalty * falseClaims));
}
