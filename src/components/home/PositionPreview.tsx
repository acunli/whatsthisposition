"use client";

import { useMemo, useState } from "react";
import { BoardStage } from "../BoardStage";
import { placementFromFen } from "@/lib/chess/fen";
import { computeFacts, mergeMarks, type Fact, type Marks } from "@/lib/facts";
import { buildLedger } from "@/lib/facts/ledger";
import { findPlans } from "@/lib/facts/plans";

/**
 * A typical isolated-queen's-pawn middlegame. Every line in the preview is worked out live from
 * the board by the same code that reads uploaded positions; nothing is written by hand.
 */
export const PREVIEW_FEN = "r1bq1rk1/pp2bppp/2n1pn2/8/3P4/2NB1N2/PP3PPP/R1BQ1RK1 w - - 0 10";

interface Reading {
  tab: string;
  lines: { text: string; tone: string }[];
  marks: Marks;
}

function read(fen: string): Reading[] {
  const facts = computeFacts(fen);
  const ledger = buildLedger(facts);
  const threats = facts.byLens.threats.slice(0, 3);
  const weak = [...ledger.w.weaknesses.slice(0, 2), ...ledger.b.weaknesses.slice(0, 2)];
  const strong = [...ledger.w.strengths.slice(0, 2), ...ledger.b.strengths.slice(0, 2)];
  const plans = findPlans(facts.ctx).slice(0, 3);
  const line = (f: Fact) => ({ text: f.title, tone: f.tone });
  const needs = (p: (typeof plans)[number]) => {
    const open = p.conditions.filter((c) => !c.met).map((c) => c.text);
    return open.length ? `${p.title} Needs: ${open.join("; ")}.` : `${p.title} It can be played now.`;
  };
  const all: Reading[] = [
    {
      tab: "Threats",
      lines: threats.length ? threats.map(line) : [{ text: "Nothing is hanging and no piece is attacked by something cheaper: a quiet position.", tone: "info" }],
      marks: mergeMarks(...threats.map((f) => f.marks)),
    },
    { tab: "Weaknesses", lines: weak.map((e) => ({ text: e.fact.title, tone: "danger" })), marks: mergeMarks(...weak.map((e) => e.fact.marks)) },
    { tab: "Strengths", lines: strong.map((e) => ({ text: e.fact.title, tone: "opportunity" })), marks: mergeMarks(...strong.map((e) => e.fact.marks)) },
    { tab: "Plans", lines: plans.map((p) => ({ text: needs(p), tone: "idea" })), marks: mergeMarks(...plans.map((p) => p.marks)) },
  ];
  return all.filter((r) => r.lines.length);
}

/** One position read four ways, on a board that draws what each reading points at. */
export function PositionPreview({ onTry }: { onTry: (fen: string) => void }) {
  const readings = useMemo(() => read(PREVIEW_FEN), []);
  const placement = useMemo(() => placementFromFen(PREVIEW_FEN), []);
  // Opens on the reading with the most to say.
  const [at, setAt] = useState(() => readings.reduce((best, r, i) => (r.lines.length > readings[best].lines.length ? i : best), 0));
  const r = readings[at];

  return (
    <figure className="pp" aria-label="A position read by the analyser">
      <div className="tabs pp-tabs" role="tablist" aria-label="What to look at">
        {readings.map((x, i) => (
          <button key={x.tab} role="tab" aria-selected={i === at} className={i === at ? "tab tab-on" : "tab"} onClick={() => setAt(i)}>
            {x.tab}
          </button>
        ))}
      </div>
      <div className="pp-main">
        <div className="pp-board">
          <BoardStage placement={placement} orientation="w" marks={r.marks} revealKey={`pp-${at}`} label="An isolated queen's pawn position" />
        </div>
        <div className="pp-side">
          <ul className="pp-lines" role="tabpanel" aria-label={r.tab}>
            {r.lines.map((l) => (
              <li key={l.text} className={`t-${l.tone}`}>
                {l.text}
              </li>
            ))}
          </ul>
          <button className="btn btn-sm pp-try" onClick={() => onTry(PREVIEW_FEN)}>
            Analyse this position
          </button>
        </div>
      </div>
    </figure>
  );
}
