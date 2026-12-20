# The explanation lab

The move explanations were judged by reading reports (`scripts/eval/README.md` §2). The lab turns that into numbers a machine can improve, and keeps improving them.

```
games ──► review (as the site does) ──► samples ──► explain (the site's own code) ──► card
                                                                                       │
            referee: native Stockfish, deeper than the card's probes ◄── every claim ──┤
                                                                                       ▼
   your A/B choices ──► reward model ──► reward ◄── critic: truth · cause · specificity · contrast · style · length
                                           │
           tuner (evolution strategy over reason/params.ts) ◄┘   idea ranker (small neural net, referee-labelled)
                                           │
                         champion ──► only if it also wins on games it never trained on ──► candidate report ──► you
```

Everything lives in `src/lib/lab/`; outputs go to `scripts/eval/out/lab/` (gitignored). Needs native Stockfish (`brew install stockfish`; `LAB_STOCKFISH` for another path). The lab skips `node_modules/.bin` when it looks for `stockfish`: under `npm run` that folder comes first on PATH and holds the site's WASM build, several times slower.

## Commands

```bash
npm run lab -- build --games scripts/eval/out/ay7u-nov.json,scripts/eval/out/ay7u-oct.json --n 90   # review games, pick moves (resumable)
npm run lab -- score [--split val|test|train|all] [--label name]                                    # explain + grade, report + failure queue
npm run lab -- fit                                       # train the idea ranker; fit the reward to your feedback
npm run lab -- tune [--gens 40] [--batch 300]            # search the parameters (train), accept only val winners
npm run lab -- diff                                      # held-out cards that read differently: site vs champion
npm run lab -- serve                                     # http://localhost:3377: pick the better card, tag what's wrong
npm run lab -- adopt                                     # write the champion into src/lib/reason/params.ts (then review the diff)
npm run lab -- loop [--gens 30] [--new 10]               # all of the above, forever; fetches Ay7u's newest games twice a day
npm run lab -- watch                                     # http://localhost:3378: live dashboard of the loop (reads files only)
```

Keep the loop's output in `scripts/eval/out/lab/loop.log` (append with `>>` when restarting) so `watch` can chart every cycle: held-out reward of the site against the candidate, false claims, the current tuning run, the ranker's AUC against the hand weights, what the tuner changed, the most common issue codes and the log. It flags a loop that has stopped or gone quiet for 20 minutes.

Options: `LAB_POOL` (engines, default 4), `LAB_REF_DEPTH` (referee depth, default 18), `LAB_DIR`, `LAB_PORT` (serve, 3377), `LAB_WATCH_PORT` (watch, 3378). `--offline` refuses any new engine search (everything from the caches).

## What the critic checks (`critic.ts`)

Each card is the exact text the review's move card shows (`src/lib/review/card.ts`, shared with `MoveInsight`). For every sentence the critic knows where it came from (an idea of the played or the better move, the reply, the opponent's threat, the alternative, the line, the headline) and checks it against the referee:

| Dimension | Question | Examples of issues |
| --- | --- | --- |
| truth | Do the concrete claims hold up against a stronger, deeper engine? | `false-material`, `false-threat`, `false-mate-threat`, `false-parry`, `false-ignored-threat`, `false-refutation`, `false-alternative`, `empty-fork`, `false-missed-material` |
| cause | Errors: does "What goes wrong" name what the move really loses, at its size? Good moves: does what the headline promises happen in the referee's line? | `loss-unnamed`, `mate-unnamed`, `missed-win-unnamed`, `why-unclear`, `unrealized-prepare` |
| specificity | Concrete pieces, squares and moves, not fallbacks? | `fallback-headline`, `fallback-better`, `mobility-count` |
| contrast | When the next best is clearly worse, does the card say why? Does the better move get a real explanation? | `why-not-missing`, `why-not-thin` |
| style, length | Broken wording, repeats, long sentences, walls of text | `capitalisation`, `repeats`, `long-sentence`, `material-vs-eval`, `threat-inherits-pickup` |

The reward is a weighted mean of the dimensions that apply, minus 8 per false claim (`DEFAULT_REWARD`), until your feedback replaces the weights.

`report.md` in each run folder is the failure queue: every issue code, most damaging first, with cards and FENs. Fix the rule behind a code in general terms (the owner's rule), then score again; the history of every run is `history.jsonl`.

## How it learns, and why it doesn't just overfit

- **Splits by game**: 60% train, 20% val, 20% test (hash of the game's address). The tuner trains on train minibatches, a change is accepted only if it also wins on val, and test is only reported.
- **Paired statistics**: candidates are compared card by card on the same cards, and must clear a t-statistic (2 on train, 1.5 on val). No candidate may add false claims.
- **Bounded parameters**: weights within ×0.25…×4 of the site's, thresholds within sensible ranges (`tune.ts`).
- **Idea ranker** (`reason/ranker.ts`, `train.ts`): a one-hidden-layer network over ~55 features of an idea and its move, trained on referee labels (did the idea come true, does its claim hold). It is only saved when it beats the hand-set weights' AUC on val, and only used when the tuner finds a `rankerBlend` that wins on val. Off on the site until adopted.
- **Reward model** (`train.ts` `fitReward`): Bradley–Terry over the critic's dimensions, fitted to your choices on the feedback page, pulled towards the hand-set reward. Used once it agrees with you more than the hand-set reward does (25+ choices).
- **Converged** means: the tuner went `patience` generations without a val win and no new games or feedback came in. The loop then waits and looks again.

Nothing reaches the site by itself: `adopt` edits `params.ts`, and that goes through the usual checks and the owner's yes.

## Engines

The card is written by the same code as the site, with native Stockfish standing in for the browser's lite build (the eval reports' cached lite searches are reused where they match). The referee is native Stockfish 19 at depth 18 by default, against the card's probes at 12–14. Every search is cached in `gen-cache.jsonl` / `ref-cache.jsonl`, so a second run of anything is pure computation.

Background shells on the maintainer's Mac are throttled to about half a core per thread: a `build` of 90 games takes about 40 minutes there, less in a foreground terminal.
