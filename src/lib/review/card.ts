/**
 * What the review's move card says, as data: which ideas it lists, what it puts under "What goes
 * wrong", the idea behind a mistake. `MoveInsight` renders these, and the explanation lab
 * (src/lib/lab) grades the same content, so the two can't drift apart.
 */
import type { InsightPoint } from "../facts/explain";
import type { Marks, PeekLine } from "../facts/types";
import { RP } from "../reason/params";
import type { SacrificeExplanation } from "../reason/sacrifice";
import type { Idea, MoveReasoning } from "../reason/types";
import { isBad, type ClassifiedMove } from "./classify";
import type { MoveStory } from "./explain";

export type CardPoint = Pick<InsightPoint, "text" | "tone" | "evidence" | "marks" | "line" | "lines">;

export const fromIdea = (i: Idea): CardPoint => ({ text: i.text, tone: i.tone, evidence: i.evidence, marks: i.marks, line: i.line });
export const engineNote = (text: string, marks: Marks, tone: CardPoint["tone"] = "info", line?: PeekLine): CardPoint => ({ text, tone, evidence: "engine", marks, line });

/** Ideas worth listing: strongest first, no near-duplicates, downsides only when they matter. */
export function listedIdeas(r: MoveReasoning, max: number): Idea[] {
  const seen = new Set<string>();
  return r.ideas
    .filter((i) => i.tone !== "danger" || i.weight >= RP.listDangerMin)
    .filter((i) => {
      const k = i.kind + i.phrase.split(" ").slice(0, 2).join(" ");
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, max);
}

export const listIdeas = (r: MoveReasoning, max: number): CardPoint[] => listedIdeas(r, max).map(fromIdea);

/** "What goes wrong" for a mistake: the reply, an ignored threat, then the move's own downsides. */
export function wrongPoints(p: MoveReasoning): CardPoint[] {
  const wrong: CardPoint[] = [];
  if (p.refutation) wrong.push(engineNote(p.refutation.text, p.refutation.marks, "danger", p.refutation.line));
  if (p.opponentThreat && !p.opponentThreat.parried)
    wrong.push(
      engineNote(`It doesn't deal with the threat: ${p.opponentThreat.text}`, p.opponentThreat.marks, "danger", p.opponentThreat.line),
    );
  wrong.push(...p.ideas.filter((i) => i.tone === "danger" && i.weight >= RP.wrongDangerMin).slice(0, 2).map(fromIdea));
  return wrong;
}

/** What a mistake was going for, if it had a real point. */
export const mistakeIntent = (p: MoveReasoning): Idea | undefined => p.ideas.find((i) => i.tone !== "danger" && i.weight >= RP.intentMin && i.kind !== "prepare");
export const intentText = (i: Idea) => `The idea was that it ${i.phrase}, but the reply above comes first.`;

/** Where a sentence on the card comes from, so the lab can check it against the right facts. */
export type CardSource =
  | { kind: "headline" }
  | { kind: "idea"; idea: Idea; of: "played" | "better" }
  | { kind: "story" }
  | { kind: "line"; of: "played" | "better" }
  | { kind: "alternative" }
  | { kind: "refutation" }
  | { kind: "threat" }
  | { kind: "intent"; idea: Idea }
  | { kind: "better-headline" }
  | { kind: "sacrifice"; title: string }
  | { kind: "opening" };

export interface CardLine {
  section: string;
  text: string;
  source: CardSource;
  line?: PeekLine;
}

/** The deeper look at a move, as the card gets it (see `useMoveReasoning`). */
export interface CardReasoning {
  played: MoveReasoning | null;
  better: MoveReasoning | null;
  sacrifice?: SacrificeExplanation | null;
}

/**
 * Every sentence the move card shows, in order, with where it comes from. Mirrors `MoveInsight`
 * branch for branch (quick explanation, brilliant, good move, mistake).
 */
export function cardLines(cm: ClassifiedMove, story: MoveStory, r: CardReasoning | null): CardLine[] {
  const out: CardLine[] = [];
  const opening = () => story.opening?.forEach((p) => out.push({ section: "Opening theory", text: p.text, source: { kind: "opening" }, line: p.line }));
  const p = r?.played;
  if (!p) {
    out.push({ section: "", text: story.headline, source: { kind: "headline" } });
    story.points.forEach((x) => out.push({ section: "", text: x.text, source: { kind: "story" }, line: x.line }));
    opening();
    return out;
  }
  if (cm.cls === "brilliant" && r.sacrifice?.steps.length) {
    out.push({ section: "", text: r.sacrifice.headline, source: { kind: "headline" } });
    r.sacrifice.steps.forEach((s) => out.push({ section: s.title, text: s.text, source: { kind: "sacrifice", title: s.title }, line: s.line }));
    opening();
    return out;
  }
  if (!isBad(cm.cls)) {
    out.push({ section: "", text: cm.cls === "brilliant" ? story.headline : p.headline, source: { kind: "headline" } });
    if (cm.cls === "brilliant") story.points.slice(0, 2).forEach((x) => out.push({ section: "", text: x.text, source: { kind: "story" }, line: x.line }));
    listedIdeas(p, cm.cls === "brilliant" ? 3 : 5).forEach((i) => out.push({ section: "", text: i.text, source: { kind: "idea", idea: i, of: "played" }, line: i.line }));
    if (p.line) out.push({ section: "", text: p.line.text, source: { kind: "line", of: "played" }, line: p.line.line });
    const a = p.alternatives[0];
    if (a) out.push({ section: "Why not something else?", text: a.text, source: { kind: "alternative" }, line: a.line });
    opening();
    return out;
  }
  out.push({ section: "", text: story.headline, source: { kind: "headline" } });
  if (p.refutation) out.push({ section: "What goes wrong", text: p.refutation.text, source: { kind: "refutation" }, line: p.refutation.line });
  if (p.opponentThreat && !p.opponentThreat.parried)
    out.push({
      section: "What goes wrong",
      text: `It doesn't deal with the threat: ${p.opponentThreat.text}`,
      source: { kind: "threat" },
      line: p.opponentThreat.line,
    });
  p.ideas
    .filter((i) => i.tone === "danger" && i.weight >= RP.wrongDangerMin)
    .slice(0, 2)
    .forEach((i) => out.push({ section: "What goes wrong", text: i.text, source: { kind: "idea", idea: i, of: "played" }, line: i.line }));
  if (p.line) out.push({ section: "", text: p.line.text, source: { kind: "line", of: "played" }, line: p.line.line });
  const intent = mistakeIntent(p);
  if (intent) out.push({ section: "", text: intentText(intent), source: { kind: "intent", idea: intent } });
  const b = r.better;
  if (b) {
    out.push({ section: `Better: ${b.label}`, text: b.headline, source: { kind: "better-headline" } });
    listedIdeas(b, 3).forEach((i) => out.push({ section: `Better: ${b.label}`, text: i.text, source: { kind: "idea", idea: i, of: "better" }, line: i.line }));
    if (b.line) out.push({ section: `Better: ${b.label}`, text: b.line.text, source: { kind: "line", of: "better" }, line: b.line.line });
  }
  opening();
  return out;
}
