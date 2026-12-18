/**
 * The reasoning engine's weights and thresholds in one place. `boardIdeas` and `reasonMove`
 * read them from here; the explanation lab (src/lib/lab) tunes them against its critic on one
 * set of games and keeps a change only if it also wins on games it never saw. The values below
 * are what the site uses.
 *
 * Weights order the ideas (the headline takes the top one or two); thresholds decide when an
 * engine probe counts (a threat, a parried threat, a "why not" worth showing).
 */
export const DEFAULT_REASON_PARAMS = {
  // ---- idea weights (ideas.ts) ----
  mate: 100,
  promotion: 60,
  materialGrabBack: 9,
  materialWinBase: 55,
  materialWinPerPoint: 8,
  tradeBase: 14,
  tradeQueensAhead: 14,
  tradeQueensDefuse: 14,
  tradeAhead: 8,
  defender: 26,
  capture: 16,
  captureLosing: 6,
  fork: 40,
  attackQueen: 16,
  attackUndefended: 14,
  attack: 11,
  skewer: 34,
  pinPawn: 6,
  pinAbsolute: 24,
  pinRelative: 18,
  discoveredCheck: 28,
  discoveredReal: 18,
  discoveredLine: 8,
  fileOpen: 15,
  fileHalfOpen: 12,
  fileTarget: 5,
  fileUsed: 8,
  seventh: 18,
  eyesKingThrough: 12,
  eyesKing: 10,
  weakCover: 9,
  battery: 10,
  joinsAttackBase: 12,
  joinsAttackMax: 8,
  pawnStorm: 9,
  castle: 12,
  kingSafety: 12,
  luft: 8,
  outpost: 17,
  centralise: 7,
  activateWorst: 10,
  activate: 4,
  trap: 26,
  restrictQueen: 7,
  restrict: 7,
  prophylaxisMany: 7,
  prophylaxis: 5,
  opensLine: 6,
  passedNewAdvanced: 16,
  passedNew: 10,
  passedPushFar: 20,
  passedPush: 11,
  structure: 9,
  pawnBreak: 10,
  kick: 12,
  space: 5,
  pressureDecisive: 14,
  pressure: 9,
  shoreUp: 9,
  castlePrep: 7,
  connectRooks: 7,
  developEarly: 9,
  develop: 6,
  saves: 14,
  protects: 12,
  prepareTrade: 16,
  prepare: 12,
  lever: 16,
  looseConcession: 6,
  loosensCover: 5,
  castlingRights: 4,
  walksIntoPin: 8,
  checkFew: 10,
  check: 6,
  outOfCheck: 5,
  planFallback: 8,
  /** A good move with no idea at least this heavy gets the engine's plan as its idea. */
  quietThreshold: 6,
  // ---- engine probes (reason.ts) ----
  threatMate: 70,
  threatBase: 28,
  threatMax: 30,
  threatScale: 25,
  parryMate: 50,
  parryBase: 24,
  parryMax: 24,
  parryScale: 30,
  /** A move this close to the best (cp) has its line described as a plan. */
  nearBest: 60,
  /** A threat counts as stopped if playing it now leaves the mover no more than this worse (cp). */
  parryTolerance: 60,
  /** "Why not the next best" is shown for a top move when the gap is at least this (cp). */
  altGap: 50,
  /** A non-top move this close to the best (cp, negative) is "about as good". */
  aboutAsGood: -40,
  /** The headline's second idea must weigh at least this share of the first. */
  headlineSecondRatio: 0.5,
  /** A threat must gain at least this much (cp) with material, or `threatCheckSize` with a check. */
  threatMinSize: 150,
  threatCheckSize: 300,
  /** A threat says "winning X" only if it gains at least this much (cp) per point of X. */
  threatBackPerPoint: 70,
  /** An engine line's material outcome is stated only within this many plies (later moves are guesses). */
  lineMaterialPlies: 8,
  /** …and only if the eval backs it: at least this much (cp) per point, up to four points. */
  lineBackPerPoint: 50,
  /** How much the learned idea ranker (ranker.ts) re-orders ideas: 0 = not at all (the site's behaviour). */
  rankerBlend: 0,
  // ---- the move card (review/card.ts) ----
  listDangerMin: 6,
  wrongDangerMin: 5,
  intentMin: 10,
};

export type ReasonParams = typeof DEFAULT_REASON_PARAMS;
export type ParamName = keyof ReasonParams;

/** The live values. Only the lab changes them (`setReasonParams`), between whole runs. */
export const RP: ReasonParams = { ...DEFAULT_REASON_PARAMS };

export function setReasonParams(p: Partial<ReasonParams>) {
  Object.assign(RP, DEFAULT_REASON_PARAMS, p);
}
