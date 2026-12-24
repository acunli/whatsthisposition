"use client";

import { countUse } from "@/lib/usage";
import dynamic from "next/dynamic";
import Link from "next/link";
import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { parseFen, validateSetup } from "@/lib/chess/fen";
import type { Color, PositionSetup } from "@/lib/chess/types";
import { PgnError, parseFirstGame, type ParsedGame } from "@/lib/review/pgn";
import { GameImport, type ImportSource } from "../review/GameImport";
import { AddToChrome } from "../AddToChrome";
import { InstallApp } from "../InstallApp";
import { useBootLogoPlayed } from "../PageVeil";
import { useTheme } from "../ThemeToggle";
import { ClassIcon } from "../review/ClassIcon";
import type { PreviewGame } from "@/lib/content/preview";
import type { MoveClass } from "@/lib/review/classify";
import { Extension } from "./Extension";
import { Faq } from "./Faq";
import { Flags } from "./Flags";
import { LabelScale } from "./LabelScale";
import { PositionPreview } from "./PositionPreview";
import { ReviewPreview } from "./ReviewPreview";
import { ReviewedCount } from "./ReviewedCount";

const HeroStage = dynamic(() => import("./HeroStage"), { ssr: false });

/** Teaching positions for single-position analysis (games are reviewed from GameImport). */
export const SAMPLES = [
  { name: "Isolated queen's pawn", fen: "r1bq1rk1/pp2bppp/2n1pn2/8/3P4/2NB1N2/PP3PPP/R1BQ1RK1 w - - 0 10" },
  { name: "Is e5 free?", fen: "r1bqkbnr/pppp1ppp/8/4p3/2BnP3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4" },
  { name: "Outside passer", fen: "8/5pk1/6p1/1P6/8/6P1/5PK1/8 w - - 0 1" },
];

/** A landing page's hero (lib/landing.ts): its own heading, and the tool its box opens with. */
export interface HomeVariant {
  title: string;
  lede: string;
  /** A game import open on this tab, or the single-position inputs. */
  tool: ImportSource | "position";
}

interface Props {
  /** Whether the hero's Add to Chrome is in view (the top bar shows its own when it isn't). */
  onHero: (inView: boolean) => void;
  onGame: (game: ParsedGame, orientation?: Color) => void;
  onPhoto: (file: File) => void;
  onFen: (setup: PositionSetup, complete: boolean) => void;
  onHand: () => void;
  onSample: (fen: string) => void;
  /** On a landing page: its hero, and its own sections (`children`) in place of the home page's. */
  variant?: HomeVariant;
  /** A reviewed game for the hero to show (src/lib/server/heroGame.ts). */
  preview?: PreviewGame | null;
  children?: ReactNode;
}

type DropHandlers = Pick<React.DOMAttributes<HTMLElement>, "onDragOver" | "onDragLeave" | "onDrop">;

/**
 * A single position, three ways: a board picture, a FEN, or a board set up by hand (plus the
 * teaching samples). `dropHandlers` is left out when a parent already takes the drop.
 */
function PositionInputs({
  drag,
  dropHandlers,
  onPhoto,
  onFen,
  onHand,
  onSample,
  samples = true,
}: Pick<Props, "onPhoto" | "onFen" | "onHand" | "onSample"> & { drag: boolean; dropHandlers?: DropHandlers; samples?: boolean }) {
  const [fen, setFen] = useState("");
  const [fenError, setFenError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const submitFen = () => {
    const r = parseFen(fen);
    if (!r.ok) {
      setFenError(r.issues[0].message);
      return;
    }
    setFenError(null);
    onFen(r.setup, validateSetup(r.setup).length === 0);
  };

  return (
    <>
      <div className="position-grid">
        <button className={drag ? "drop drop-on" : "drop"} onClick={() => input.current?.click()} {...dropHandlers}>
          <span className="drop-icon" aria-hidden>
            <svg viewBox="0 0 24 24">
              <path d="M4 8h3l2-3h6l2 3h3v11H4z" />
              <circle cx="12" cy="13" r="3.5" />
            </svg>
          </span>
          <span>
            <span className="drop-title">Board screenshot or photo</span>
            <span className="drop-sub">Drop it here or choose a file. It&apos;s read on your device.</span>
          </span>
        </button>
        <div className="position-side">
          <form
            className="dock-fen"
            onSubmit={(e) => {
              e.preventDefault();
              submitFen();
            }}
          >
            <input className="input input-code" placeholder="Paste a FEN" value={fen} onChange={(e) => setFen(e.target.value)} aria-label="FEN" spellCheck={false} />
            <button className="btn" disabled={!fen.trim()}>
              Analyse
            </button>
          </form>
          {fenError && <p className="hero-issue">{fenError}</p>}
          <div className="dock-row">
            <button className="chip" onClick={onHand}>
              Set up a board
            </button>
            {samples &&
              SAMPLES.map((s) => (
                <button key={s.name} className="chip" onClick={() => onSample(s.fen)}>
                  {s.name}
                </button>
              ))}
          </div>
        </div>
      </div>
      <input
        ref={input}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onPhoto(f);
        }}
      />
    </>
  );
}

/**
 * Can the browser do WebGL? Checked without creating a throwaway context: that alone
 * can stall the main thread for a long time (GPU start-up). If the stage fails anyway,
 * StageBoundary leaves the hero without it.
 */
function useWebGL() {
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time capability check
    setOk(typeof window !== "undefined" && ("WebGL2RenderingContext" in window || "WebGLRenderingContext" in window));
  }, []);
  return ok;
}

/** Shows nothing if the 3D stage throws (no WebGL context, lost GPU). */
class StageBoundary extends Component<{ children: ReactNode; onError: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onError();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Whether a media query matches, kept in sync as the window changes. */
function useMedia(query: string) {
  const [r, setR] = useState(false);
  useEffect(() => {
    const m = window.matchMedia(query);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync with the media query
    setR(m.matches);
    const on = () => setR(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return r;
}

export function Home({ onHero, onGame, onPhoto, onFen, onHand, onSample, variant, preview, children }: Props) {
  const [drag, setDrag] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  const positionFirst = variant?.tool === "position";
  const reduced = useMedia("(prefers-reduced-motion: reduce)");
  const webgl = useWebGL();
  // The 3D stage starts once the loading logo has played: compiling its shaders on a
  // phone takes long enough to make the logo stutter if both run at once.
  const logoPlayed = useBootLogoPlayed();
  const [failed, setFailed] = useState(false);
  const stage3d = !!preview && webgl !== false && !reduced && !failed;
  const [ready, setReady] = useState(false);

  // How far the page has scrolled through the stage: 0 on the hero shot, 1 on the whole board.
  // The stage draws only while on screen.
  const stageRef = useRef<HTMLDivElement>(null);
  const heroRef = useRef<HTMLElement>(null);
  const progress = useRef(0);
  const [stageOn, setStageOn] = useState(true);
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const on = () => {
      const r = el.getBoundingClientRect();
      const vh = window.innerHeight;
      // A hero taller than the screen (a returning player's games, a short phone) scrolls by first:
      // the stage grows by the difference and the camera waits for it.
      const hero = heroRef.current?.offsetHeight ?? 0;
      const extra = Math.max(0, hero - vh);
      if (extra > 0) el.style.setProperty("--hero-h", `${hero}px`);
      else el.style.removeProperty("--hero-h");
      progress.current = Math.min(1, Math.max(0, (-r.top - extra) / (vh * 0.9)));
      el.style.setProperty("--p", progress.current.toFixed(3));
      // As the stage scrolls away, its subtitle and badge go first.
      el.style.setProperty("--out", Math.min(1, Math.max(0, (vh - r.bottom) / (vh * 0.25))).toFixed(3));
      // The top bar is see-through over the stage only: past it, the page's content runs under it.
      el.classList.toggle("lp-stage-past", r.bottom < 72);
    };
    on();
    window.addEventListener("scroll", on, { passive: true });
    window.addEventListener("resize", on, { passive: true });
    const io = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(([e]) => setStageOn(e.isIntersecting));
    io?.observe(el);
    const ro = typeof ResizeObserver === "undefined" || !heroRef.current ? null : new ResizeObserver(on);
    if (heroRef.current) ro?.observe(heroRef.current);
    return () => {
      window.removeEventListener("scroll", on);
      window.removeEventListener("resize", on);
      io?.disconnect();
      ro?.disconnect();
    };
  }, []);

  // The key moment on the board: its label over the piece, its sentence as a subtitle.
  const badgeRef = useRef<HTMLDivElement>(null);
  const [moment, setMoment] = useState<number | null>(null);
  const [lastMoment, setLastMoment] = useState(0);
  const onMoment = (i: number | null) => {
    setMoment(i);
    if (i !== null) setLastMoment(i);
  };
  const shownMoment = preview?.moments[moment ?? lastMoment];
  // Pointing at a label in the legend shows that label's move on the board and holds it.
  const pinRef = useRef<number | null>(null);
  const theme = useTheme();
  const [pinned, setPinned] = useState<MoveClass | null>(null);
  const onPick = (cls: MoveClass | null) => {
    const i = cls && preview ? preview.moments.findIndex((m) => m.cls === cls) : -1;
    pinRef.current = i >= 0 ? i : null;
    setPinned(i >= 0 ? cls : null);
  };

  // The top bar's Add to Chrome waits until the hero's has scrolled away, so the first screen shows it once.
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = moreRef.current;
    if (!el || positionFirst || typeof IntersectionObserver === "undefined") {
      onHero(false);
      return;
    }
    const io = new IntersectionObserver(([e]) => onHero(e.isIntersecting), { rootMargin: "-64px 0px 0px 0px" });
    io.observe(el);
    return () => {
      io.disconnect();
      onHero(true);
    };
  }, [onHero, positionFirst]);

  const boxRef = useRef<HTMLDivElement>(null);
  const positionRef = useRef<HTMLElement>(null);
  const gameRef = useRef<HTMLElement>(null);
  const scrollTo = (el: HTMLElement | null, block: ScrollLogicalPosition) => {
    el?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block });
    el?.querySelector<HTMLInputElement>("input, textarea")?.focus({ preventScroll: true });
  };

  /** A dropped .pgn is reviewed; a dropped image is read as a board photo. */
  const dropFile = async (f: File) => {
    setDropError(null);
    if (f.type.startsWith("image/")) return onPhoto(f);
    if (/\.pgn$|\.txt$/i.test(f.name) || f.type.startsWith("text/")) {
      try {
        const g = parseFirstGame(await f.text());
        countUse("review", "file");
        onGame(g);
      } catch (e) {
        setDropError(e instanceof PgnError ? e.message : "That file couldn't be read as a game.");
      }
      return;
    }
    setDropError("Drop a board photo (JPEG, PNG, WebP) or a .pgn file.");
  };
  const dropHandlers: DropHandlers = {
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      setDrag(true);
    },
    onDragLeave: () => setDrag(false),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setDrag(false);
      const f = e.dataTransfer.files[0];
      if (f) void dropFile(f);
    },
  };

  const gameShow = preview ? <ReviewPreview g={preview} /> : null;

  return (
    <div className="lp">
      <div ref={stageRef} className={stage3d ? "lp-stage lp-stage-3d" : "lp-stage"}>
        {stage3d && (
          <div className={ready ? "lp-view lp-view-on" : "lp-view"} aria-hidden>
            {webgl && logoPlayed && (
              <StageBoundary onError={() => setFailed(true)}>
                <HeroStage game={preview} progress={progress} active={stageOn} onMoment={onMoment} badge={badgeRef} pin={pinRef} light={theme === "light"} onReady={() => setReady(true)} />
              </StageBoundary>
            )}
            <div className="lp-badge" ref={badgeRef}>
              {shownMoment && <ClassIcon cls={shownMoment.cls} size={46} />}
            </div>
            <p className={moment === null ? "lp-sub" : "lp-sub lp-sub-on"}>{shownMoment?.headline}</p>
          </div>
        )}

        <section ref={heroRef} className={drag ? "lp-hero lp-hero-drop" : "lp-hero"} aria-labelledby="hero-title" {...dropHandlers}>
          <div className="lp-hero-copy">
            <h1 className={variant ? "lp-h1 lp-h1-long" : "lp-h1"} id="hero-title">
              {variant?.title ?? "Free chess game review."}
            </h1>
            <p className="lp-hero-lede">{variant?.lede ?? "Every move labelled and explained."}</p>

            <div ref={boxRef} className="lp-box">
              {positionFirst ? (
                // The hero takes the drop itself, so the drop zone inside it doesn't.
                <PositionInputs drag={drag} onPhoto={onPhoto} onFen={onFen} onHand={onHand} onSample={onSample} />
              ) : (
                <GameImport onGame={onGame} initialSource={variant?.tool === "position" ? undefined : variant?.tool} bare />
              )}
              {dropError && <p className="hero-issue">{dropError}</p>}
            </div>

            <div className="lp-hero-more" ref={moreRef}>
              {positionFirst ? (
                <button className="btn btn-ghost lp-alt" onClick={() => scrollTo(gameRef.current, "start")}>
                  Review a whole game instead
                </button>
              ) : (
                <>
                  <InstallApp className="btn btn-primary" />
                  <AddToChrome from="hero" className="btn btn-chrome">
                    Add to Chrome
                  </AddToChrome>
                  <button className="btn btn-ghost lp-alt" onClick={() => scrollTo(positionRef.current, "start")}>
                    Analyse a position
                  </button>
                </>
              )}
            </div>
            {!variant && <ReviewedCount />}
          </div>
        </section>

        {stage3d && preview && (
          <div className="lp-replay">
            <div className="lp-replay-in">
              <h2 className="lp-h2">Every move gets a label.</h2>
              <LabelScale
                active={moment !== null ? (preview.moments[moment]?.cls ?? null) : null}
                pinned={pinned}
                shown={preview.moments.map((m) => m.cls)}
                onPick={onPick}
              />
              <p className="lp-replay-game">
                {preview.white} vs {preview.black}.{" "}
                <Link href={`/games/${preview.slug}/review`} rel="nofollow">
                  Open the full review
                </Link>
              </p>
            </div>
          </div>
        )}
      </div>

      {!variant && (
        <div className="lp-proof">
          <div className="lp-proof-in">
            <Flags />
          </div>
        </div>
      )}

      {!variant && !stage3d && (
        <section className="lp-sec" aria-labelledby="labels-title">
          <h2 className="lp-h2 lp-head" id="labels-title">
            Every move gets a label.
          </h2>
          <div className="lp-split">
            {gameShow}
            <LabelScale />
          </div>
        </section>
      )}

      {!variant && <Extension compact />}

      {positionFirst && (
        <section className="lp-sec" aria-label="An example position">
          <PositionPreview onTry={onSample} />
        </section>
      )}

      {positionFirst ? (
        <section className={gameShow ? "lp-sec lp-split" : "lp-sec"} ref={gameRef} id="game" aria-labelledby="game-title">
          <div className="lp-split-copy">
            <h2 className="lp-h2" id="game-title">
              Review a whole game
            </h2>
            <p className="lp-lede">A Chess.com or Lichess username, a game link or a PGN.</p>
            <div className="lp-box">
              <GameImport onGame={onGame} />
            </div>
          </div>
          {gameShow}
        </section>
      ) : (
        <section className="lp-sec lp-split lp-position" ref={positionRef} id="position" aria-labelledby="position-title">
          <h2 className="lp-h2" id="position-title">
            Or just one position.
          </h2>
          <PositionInputs drag={drag} dropHandlers={dropHandlers} onPhoto={onPhoto} onFen={onFen} onHand={onHand} onSample={onSample} samples={false} />
        </section>
      )}

      {variant ? (
        children
      ) : (
        <>
          <Faq lede="" />

          <section className="lp-sec">
            <div className="lp-close">
              <h2 className="lp-h2">No account, no daily limit.</h2>
              <button className="btn btn-primary btn-big" onClick={() => scrollTo(boxRef.current, "center")}>
                Review a game
              </button>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
