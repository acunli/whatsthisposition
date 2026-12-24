import type { ReactNode } from "react";
import Link from "@/components/Link";
import { LANDING } from "@/lib/landing";
import { CLASS_INFO, type MoveClass } from "@/lib/review/classify";
import { ClassIcon } from "../review/ClassIcon";

/**
 * The labels' legend: a scale of how much of the mover's winning chances a move gives away
 * next to Stockfish's best (the thresholds in src/lib/review/classify.ts), then the labels that
 * measure something else. Beside the home page's replay, the label on the board lights up, and
 * pointing at a label (hover, focus or a tap) shows its move on the board (`onPick`).
 */
const SCALE: { cls: MoveClass; edge?: string }[] = [
  { cls: "best" },
  { cls: "excellent", edge: "2%" },
  { cls: "good", edge: "5%" },
  { cls: "inaccuracy", edge: "10%" },
  { cls: "mistake", edge: "20%" },
  { cls: "blunder" },
];

const OTHERS: MoveClass[] = ["brilliant", "great", "miss", "book", "forced"];

interface Props {
  /** The label on the board. */
  active?: MoveClass | null;
  /** The label held on the board by the visitor. */
  pinned?: MoveClass | null;
  /** The labels the board can show; the others can't be picked. */
  shown?: MoveClass[];
  onPick?: (cls: MoveClass | null) => void;
}

export function LabelScale({ active = null, pinned = null, shown, onPick }: Props) {
  const on = (cls: MoveClass) => (cls === active ? "lscale-on" : undefined);
  const mouse = (e: { nativeEvent: Event }) => (e.nativeEvent as PointerEvent).pointerType === "mouse";
  // A label's icon and name: a button that shows its move when the board has one. A mouse shows
  // it while over the label, the keyboard while focused, a tap until the label is tapped again.
  const item = (cls: MoveClass, size: number, extra?: ReactNode) => {
    const body = (
      <>
        <ClassIcon cls={cls} size={size} />
        <span className="lscale-name">{CLASS_INFO[cls].label}</span>
        {extra}
      </>
    );
    if (!onPick || !shown?.includes(cls)) return body;
    return (
      <button
        type="button"
        className="lscale-pick"
        aria-pressed={pinned === cls}
        title={`Show the ${CLASS_INFO[cls].label} move`}
        onPointerEnter={(e) => mouse(e) && onPick(cls)}
        onPointerLeave={(e) => mouse(e) && onPick(null)}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && onPick(cls)}
        onBlur={() => onPick(null)}
        onClick={(e) => !mouse(e) && onPick(pinned === cls ? null : cls)}
      >
        {body}
      </button>
    );
  };
  return (
    <figure className={active ? "lscale lscale-live" : "lscale"}>
      <ol className="lscale-row" aria-label="Labels by the winning chances a move gives away">
        {SCALE.map(({ cls, edge }) => (
          <li key={cls} className={on(cls)} style={{ ["--cls" as string]: CLASS_INFO[cls].color }}>
            {item(cls, 22, <span className="lscale-bar" aria-hidden />)}
            {edge && <span className="lscale-edge">{edge}</span>}
          </li>
        ))}
      </ol>
      <figcaption className="lscale-axis">Winning chances given away</figcaption>
      <ul className="lscale-others">
        {OTHERS.map((cls) => (
          <li key={cls} className={on(cls)} style={{ ["--cls" as string]: CLASS_INFO[cls].color }}>
            {item(cls, 18)}
          </li>
        ))}
      </ul>
      <Link className="lscale-how" href={LANDING.labels.path}>
        How labels are decided
      </Link>
    </figure>
  );
}
