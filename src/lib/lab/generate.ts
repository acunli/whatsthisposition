/**
 * Explains a sample exactly as the review's move card does (`useMoveReasoning` + `MoveInsight`):
 * the instant explanation, the reasoning engine on the played move and on the better move, the
 * sacrifice explainer for Brilliant moves, and the card's sentences in order.
 */
import type { Searcher } from "../deep/deep";
import { findThreat, reasonMove } from "../reason/reason";
import { explainSacrifice } from "../reason/sacrifice";
import { cardLines, type CardLine, type CardReasoning } from "../review/card";
import { explainReviewMove, type MoveStory } from "../review/explain";
import type { Sample } from "./dataset";

/** The probe depth of the move card (`useMoveReasoning`'s DEPTH). */
export const CARD_DEPTH = 14;

export interface Explained {
  story: MoveStory;
  reasoning: CardReasoning;
  card: CardLine[];
}

export async function explainSample(s: Sample, search: Searcher, depth = CARD_DEPTH): Promise<Explained> {
  const cm = s.cm;
  const m = cm.move;
  const story = explainReviewMove(cm, s.prev);
  if (cm.cls === "book" || cm.cls === "forced") return { story, reasoning: { played: null, better: null }, card: cardLines(cm, story, null) };
  const threatBefore = await findThreat(m.fenBefore, search, depth - 2, cm.bestLine?.eval ?? cm.evalBefore);
  const played = await reasonMove({
    fen: m.fenBefore,
    uci: m.uci,
    line: cm.replyLine ? { pv: [m.uci, ...cm.replyLine.pv], eval: cm.evalAfter, depth: cm.replyLine.depth } : undefined,
    best: cm.bestLine ?? undefined,
    second: cm.secondLine ?? undefined,
    search,
    depth,
    threatBefore,
  });
  const better =
    cm.bestUci && cm.bestUci !== m.uci && cm.bestLine
      ? await reasonMove({ fen: m.fenBefore, uci: cm.bestUci, line: cm.bestLine, best: cm.bestLine, second: cm.secondLine ?? undefined, search, depth, threatBefore })
      : null;
  const sacrifice =
    cm.cls === "brilliant"
      ? await explainSacrifice({
          fen: m.fenBefore,
          uci: m.uci,
          reply: cm.replyLine ? { pv: cm.replyLine.pv, eval: cm.evalAfter, depth: cm.replyLine.depth } : undefined,
          best: cm.bestLine ?? undefined,
          second: cm.secondLine ?? undefined,
          quiet: cm.quietLine ?? undefined,
          threatBefore,
          search,
          depth,
        }).catch(() => null)
      : null;
  const reasoning = { played, better, sacrifice };
  return { story, reasoning, card: cardLines(cm, story, reasoning) };
}
