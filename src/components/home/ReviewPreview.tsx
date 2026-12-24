"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "@/components/Link";
import { placementFromFen } from "@/lib/chess/fen";
import type { Color, Square } from "@/lib/chess/types";
import type { PreviewGame } from "@/lib/content/preview";
import { CLASS_INFO } from "@/lib/review/classify";
import { BoardStage } from "../BoardStage";
import { ClassIcon } from "../review/ClassIcon";

const W = 600;
const H = 64;

/** White's winning chances over the game, with the key moments as dots to pick. */
function Curve({ g, at, onPick }: { g: PreviewGame; at: number; onPick: (i: number) => void }) {
  const n = Math.max(1, g.curve.length - 1);
  const x = (i: number) => (i / n) * W;
  const y = (p: number) => H - (p / 100) * H;
  const line = g.curve.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p).toFixed(1)}`).join(" ");
  const ply = g.moments[at].ply;
  return (
    <div className="rp-curve">
      <div className="rp-curve-in">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden>
          <path className="rp-curve-w" d={`${line} L${W},${H} L0,${H} Z`} />
          <line className="rp-curve-mid" x1={0} x2={W} y1={H / 2} y2={H / 2} />
          <line className="rp-curve-at" x1={x(ply)} x2={x(ply)} y1={0} y2={H} />
        </svg>
        {g.moments.map((m, i) => (
          <button
            key={m.ply}
            className={i === at ? "rp-dot rp-dot-on" : "rp-dot"}
            style={{ left: `${(m.ply / n) * 100}%`, top: `${100 - (g.curve[m.ply] ?? 50)}%`, ["--cls" as string]: CLASS_INFO[m.cls].color }}
            onClick={() => onPick(i)}
            aria-label={`${m.name}, ${CLASS_INFO[m.cls].label}`}
            tabIndex={-1}
          />
        ))}
      </div>
    </div>
  );
}

function Player({ g, c }: { g: PreviewGame; c: Color }) {
  const acc = g.accuracy[c];
  return (
    <div className="rp-player">
      <span className={`rp-swatch rp-swatch-${c}`} aria-hidden />
      <span className="rp-name">
        {c === "w" ? g.white : g.black}
        {(c === "w" ? g.whiteElo : g.blackElo) && <span className="rp-elo"> {c === "w" ? g.whiteElo : g.blackElo}</span>}
      </span>
      <span className="rp-acc" title="Accuracy, on Chess.com's scale">
        {acc != null ? acc.toFixed(1) : "–"}
      </span>
    </div>
  );
}

/** How long each moment stays before the next plays by itself. */
const STEP_MS = 4800;

/**
 * A real review on the home page: a game from /games (picked by rule, src/lib/server/heroGame.ts)
 * with its key moments, each one the board after the move, its label and what the review says
 * about it. The moments play one after another while it's on screen; picking one, in the list or
 * on the curve, stops that and plays it.
 */
export function ReviewPreview({ g }: { g: PreviewGame }) {
  const [at, setAt] = useState(g.first);
  const [auto, setAuto] = useState(true);
  const box = useRef<HTMLElement>(null);
  const hover = useRef(false);
  useEffect(() => {
    const el = box.current;
    if (!auto || !el || g.moments.length < 2 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let seen = false;
    const io = new IntersectionObserver(([e]) => (seen = e.isIntersecting), { threshold: 0.4 });
    io.observe(el);
    const timer = setInterval(() => {
      if (seen && !hover.current && document.visibilityState === "visible") setAt((a) => (a + 1) % g.moments.length);
    }, STEP_MS);
    return () => {
      clearInterval(timer);
      io.disconnect();
    };
  }, [auto, g.moments.length]);
  const pick = (i: number) => {
    setAuto(false);
    setAt(i);
  };
  const m = g.moments[at];
  const placement = useMemo(() => placementFromFen(m.fen), [m.fen]);
  const from = m.from as Square;
  const to = m.to as Square;
  const info = CLASS_INFO[m.cls];

  return (
    <figure
      ref={box}
      className="rp"
      aria-label={`A real review: ${g.white} against ${g.black}`}
      onMouseEnter={() => (hover.current = true)}
      onMouseLeave={() => (hover.current = false)}
    >
      <div className="rp-players">
        <Player g={g} c="w" />
        <Player g={g} c="b" />
      </div>
      <div className="rp-main">
        <div className="rp-board">
          <BoardStage
            placement={placement}
            orientation={g.as}
            lastMove={{ from, to }}
            animate={{ from, to, key: `${m.ply}` }}
            stamp={{ sq: to, node: <ClassIcon cls={m.cls} size={26} />, key: `${m.ply}` }}
            label={`The position after ${m.name}`}
          />
        </div>
        <div className="rp-side">
          <div className="rp-now" key={m.ply}>
            <p className="rp-cls" style={{ ["--cls" as string]: info.color }}>
              <ClassIcon cls={m.cls} size={22} />
              {info.label}
            </p>
            <p className="rp-headline">{m.headline}</p>
          </div>
          <div className="rp-moments" role="group" aria-label="Key moments">
            {g.moments.map((k, i) => (
              <button key={k.ply} className={i === at ? "rp-moment rp-moment-on" : "rp-moment"} onClick={() => pick(i)} aria-pressed={i === at}>
                <ClassIcon cls={k.cls} size={18} />
                <span className="rp-moment-name">{k.name}</span>
                <span className="rp-moment-cls">{CLASS_INFO[k.cls].label}</span>
              </button>
            ))}
            <Link className="rp-open" href={`/games/${g.slug}/review`} rel="nofollow">
              Open the full review
            </Link>
          </div>
        </div>
      </div>
      <Curve g={g} at={at} onPick={pick} />
    </figure>
  );
}
