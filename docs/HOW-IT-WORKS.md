# How what’sthisposition works

This is the long version: what the site does, how each part works, the exact rules behind every label, how the explanations are built, and how we checked that they are any good. It is written for curious players and for contributors. For the comparison with other sites, see [COMPARISON.md](COMPARISON.md); for hosting, [DEPLOY.md](DEPLOY.md).

**Contents**

1. [The idea](#1-the-idea)
2. [Architecture at a glance](#2-architecture-at-a-glance)
3. [Game review](#3-game-review)
4. [How a move is explained](#4-how-a-move-is-explained)
5. [Why it's brilliant](#5-why-its-brilliant)
6. [Openings](#6-openings)
7. [Position analysis and plans](#7-position-analysis-and-plans)
8. [The board](#8-the-board)
9. [Reading a screenshot](#9-reading-a-screenshot)
10. [Speed and loading](#10-speed-and-loading)
11. [Privacy and security](#11-privacy-and-security)
12. [How we know it works](#12-how-we-know-it-works)
13. [Limitations](#13-limitations)
14. [Reviewed games](#14-reviewed-games)

---

## 1. The idea

Most analysis tools tell you **what** the engine thinks: a number, a best move, a label. Club players then have to work out **why** themselves, from an engine line they can't picture.

what’sthisposition is built around the *why*:

- **Every reason is grounded.** It is a fact about the board ("the knight on c3 attacks the rook on a4"), or the result of a targeted engine search ("after 30…Qxa4 31.Be7, White threatens mate"). Nothing is written by a language model, and nothing is guessed from the evaluation alone.
- **Every line can be seen.** Moves named in an explanation are hoverable; a small board plays them out.
- **The rules are the same for every game.** Nothing is tuned to one position, and every label's rule is documented below and on the home page.

It is for intermediate players (roughly 800 to 1800) who want to understand their own games.

## 2. Architecture at a glance

```mermaid
flowchart LR
  subgraph Browser["Visitor's browser (all the heavy work)"]
    UI["Next.js + React UI"]
    Pool["Review pool: 1–4 Stockfish workers"]
    Page["Page engine: explanations, plans"]
    Lines["Lines engine: live top lines"]
    CNN["Photo reader: board detector + 2 small CNNs"]
    Book["Opening book (2.8 MB, lazy)"]
  end
  subgraph Server["Server (light)"]
    Static["Static files: engine, models, book, pieces"]
    Games["/api/games: Chess.com + Lichess proxy"]
    Vision["/api/recognize: optional cloud reader"]
  end
  UI --> Pool & Page & Lines & CNN
  UI -- fetch --> Static & Games
  UI -. optional .-> Vision
  Games --> Ext["api.chess.com / lichess.org"]
```

- **Engine:** Stockfish 19, the "lite" single-threaded WebAssembly build (about 1.8 MB), runs in Web Workers. A game review uses a pool of up to four workers (one fewer than the CPU's cores). Explanations and plan checks use one more worker, and the live "engine lines" panel a third, so they never wait on each other.
- **Server:** Next.js serves the static files and two small API routes. `/api/games` exists because Chess.com and Lichess want a proper User-Agent and because some of their endpoints don't allow cross-origin requests from browsers. The optional `/api/recognize` reads angled photos of real boards with a vision model, when the host configures a key.
- **No accounts, and nothing a visitor imports is stored anywhere.** The only database holds anonymous hourly usage counts (§11).

## 3. Game review

### 3.1 Import

A game can come from:
- a **Chess.com username** (the public PubAPI, last three monthly archives) or game link (the JSON Chess.com's own game page loads, `/callback/{live|daily}/game/{id}`, which the extension reads too; a `chess.com/game/{id}` link is tried as live, then daily);
- a **Lichess username** or game link (also a study's or broadcast's game: `lichess.org/api/study/{study}/{chapter}.pgn`, since each broadcast round is a study);
- a player's profile page on either site (`lichess.org/@/name`, `chess.com/member/name`), which lists that player's games;
- a **pasted or dropped PGN** (a game link pasted into the PGN box is fetched like one typed into a site's box);
- a **link carrying the game** (`/#review=<PGN, base64url>&as=w|b&depth=18`), which is what the browser extension opens. The game is in the URL's fragment, which browsers never send to a server.

The review opens on a page of its own, **`/review`** (`Studio.tsx`), without reloading anything: the browser's Back button returns to the page the game was picked on, and Forward goes back to the review. The game, and its finished review once the engine is done, are kept in the tab's session storage (`src/lib/review/kept.ts`), so reloading `/review` shows the same review without searching again; a tab that never had a game is sent to the home page. Deep-analysing a position adds `?fen=` to the review's address, so Back returns to the review. A shared review (`/r/<id>`) and a reviewed game (`/games/<slug>/review`) keep their own addresses. `/review` isn't indexed (`noindex`): it has nothing of its own without the visitor's game.

The PGN parser handles real-world files: comments, clock times (`[%clk]`), variations, NAGs, several games in one file, and games starting from a FEN, and move lists written other ways (`½-½`, `e.p.`, `1…`, `++`, figurines such as ♘f3, castling with zeros). Every move is replayed with chess.js, and the first illegal move is reported by move number.

### 3.2 Two passes with the engine

1. **First pass.** Every position (the start, then after each move) goes to the worker pool in game order, with two lines per position (MultiPV 2), at the chosen depth: Fast 12, **Standard 14** (the default), Thorough 18. Each search starts with a fresh hash (`ucinewgame`), so the result doesn't depend on which worker happened to search what before: reviews are reproducible. Moves get their labels as soon as both sides of them are known.
2. **Verification pass.** Shallow searches misjudge exactly the moves that matter: sacrifices and blunders. Both sides of every Brilliant, Great, Mistake, Miss and Blunder, and of every near-best sacrifice, are searched again **four plies deeper**. Both passes run as **one queue** (`runReview`): a deeper search starts as soon as an engine is free and the move's first-pass labels are known, the slowest ones first, so no engine waits on the last first-pass position (which is what used to hold a review at "39/40"). A quarter of the engines may take deeper searches before the first pass is done, so the longest of them doesn't start last. Which positions are checked is still decided from the finished first pass, so the result doesn't depend on timing.
3. **Speed, without changing the result.** The engines are the review's real work, so nothing else may keep them waiting:
   - **Labelling is cheap.** Each move is labelled again only when a search on either side of it changes; the move before it is compared by what it says (its label and the chances before it), not as an object, so a deeper search no longer re-labels every later move. Legal moves, which the sacrifice and piece-safety checks ask for again and again, are generated once per position (`safety.ts`). Before this (2026-11-17) labelling took up to seconds of the page's time per deeper search, and every engine waited for its next job meanwhile: in one 36-move game the page was busy for 13 of 19 seconds.
   - **No search can run away.** A few positions make the engine's search explode (a trapped king, a long series of checks): one depth-14 search took over 14 million nodes, minutes in a browser, against a median of about 130,000. Every review search also stops at a node cap (`reviewNodes`: 3 million at depth 14, doubling every two plies, so 12 million at 18), far above any normal search, so only those explosions are cut short, at the deepest depth they finished. Single-threaded Stockfish counts nodes the same way every time, so a capped search is just as reproducible.
   - **Downloads start early.** Once a player's game list is on screen, the engine and the opening book start downloading (`warm.ts`), so a first review doesn't wait for 4.6 MB. (In the Immortal Game, depth 14 calls 19.e5 a blunder; depth 18 calls it an inaccuracy.) When a sacrifice's runner-up is a sacrifice too, one more search finds the best move that gives nothing away, so the sacrifice can be measured against playing it safe (§3.4).

### 3.3 The browser extension

The browser extension (`extension/`) runs this same review on a finished Chess.com or Lichess game, inside a card on the game's page:

- **On request:** click the toolbar button on a Chess.com tab and it finds the game (from the URL; Chess.com's Game Review button, a link to `/analysis/game/live/{id}?tab=review`; the newest linked game; or the signed-in player's newest game) and opens a review card in the corner. Chess.com's game endpoint (`/callback/live/game/{id}`) says whether the game is over (`isFinished`), so a game in progress is never analysed.
- **By itself on Chess.com** (`extension/src/content.ts`): the card opens when a game played on its page ends, unless its user unticks **Chess.com** under the toolbar button's **Open the card by itself when a game ends on** (ticked to begin with; kept in the extension as `chesscom`). Unticked, the page script neither watches the page nor asks Chess.com anything; the toolbar button still reviews the game on the page.
- **On Lichess** (`extension/src/lichess.ts`), once its user ticks **Lichess** under the toolbar button's **Open the card by itself when a game ends on** (an optional permission for `lichess.org`, so that adding Lichess didn't make browsers disable copies already installed; the toolbar button works on a Lichess tab without it): the card opens by itself when a game played or watched on its own page ends. It never reads the moves on the page (Lichess renames its move list's tags now and then to stop cheating tools); it looks only for the end (`.result-wrap`, the result under the moves, or `.follow-up`, the buttons after a game) and then reads the game from Lichess's export, `lichess.org/game/export/{id}`, the same JSON and PGN the site imports (`src/lib/review/lichessGame.ts`). Nothing is asked of Lichess about a game until its page shows that it is over; aborted games and variants get no card. A game opened already finished gets the card by itself only if it ended in the last 10 minutes; the toolbar button works on any finished game.
- **The moves** (Chess.com) come in Chess.com's compact TCN encoding (two characters a move, with promotions packed into the target square), decoded in `src/lib/review/chesscomGame.ts` and replayed with chess.js into a PGN.
- **The review** is the site's code, bundled with esbuild: the same labels, accuracy formula, opening book and default depth, with the verification pass. Stockfish runs in a hidden extension page (an offscreen document), not in the card: the card is embedded in the chess site's page, where the browser may not let it start workers.
- **Handing over:** "See every move explained" opens the site with the game and the finished review in the link's fragment (`&data=…`: each position's depth, evaluation and lines, gzipped, about 4–8 KB). The site shows that review straight away instead of searching again; changing the depth on the site runs a fresh one. The card shows both accuracies and the label counts per player, then links to the full review on the site.

### 3.4 The labels

Each move is judged by how much of the mover's **expected score** it gives up compared with the engine's best move. Expected score comes from Lichess's win-probability curve, `1 / (1 + e^(−0.00368208 · centipawns))`; a forced mate counts as 1 or 0.

| Label | Rule |
| --- | --- |
| **Forced** | The only legal move. |
| **Book** | Opening theory, while the game is still in book: on a named opening line, or a move strong players really choose here (§6), and not one the engine calls a mistake. |
| **Best** | The engine's top move, or loses less than 0.005. A checkmating move is Best. |
| **Excellent** | Loses less than 0.02. |
| **Good** | Loses less than 0.05. |
| **Inaccuracy** | Loses less than 0.10. |
| **Mistake** | Loses less than 0.20. |
| **Blunder** | Loses 0.20 or more, or walks into a forced mate. |
| **Great** | The top move when the second-best move loses at least 0.10: the only good move. Not a free capture, and not a mate the mover already had. |
| **Brilliant** | The top move, a **real sacrifice**, and **better than playing it safe**: at least 0.01 better than the best move that gives nothing away (about the engine's noise, so a liquidation a quiet move matches doesn't count). When the second-best move is a sacrifice too, that quiet move gets a search of its own. |
| **Miss** | An Inaccuracy, Mistake or Blunder that only lets a chance go (Chess.com: "fails to take advantage of a tactical opportunity, find mate, or punish an opponent's bad move"). There was a chance: the best line mates, or wins at least two points of material more than the game's line, or the mover was winning (0.70 on the players' own curve, below) and isn't after the move. And the move gives nothing away itself: it doesn't allow mate or lose two points or more along the engine's line, and a winning position let go doesn't end lost (below 0.30: that is damage the line doesn't show yet). An Inaccuracy only counts when it costs at least 0.10 on the players' curve. Otherwise the move keeps its band: Chess.com's Blunder, too, "must lose material or allow checkmate". |

The bands follow Chess.com's published expected-points model; Great and Brilliant are only considered when the mover isn't already completely winning without the move (below 0.93), is still doing fine after it (above 0.45), wasn't in check, and isn't simply promoting to a queen.

**"Already decided" depends on who is playing.** Chess.com says its Brilliant is "more generous for beginners", and the data agrees: on 42,000 positions from evenly matched Chess.com games (`scripts/eval/fit-winprob.py`), players below about 2600 convert an advantage like a win-chance curve **0.73 times as steep** as Lichess's (which matches 3000-level blitz). For them +7 is not yet a sure thing; 0.93 arrives around +10. So these two gates (and Miss's "winning", above) use the players' own curve (their average rating from the PGN; the factor rises to 1 at 3000; Lichess's curve when no rating is known). The bands, margins and accuracy stay on Lichess's curve. For Brilliant, "without the move" means without sacrificing: the best quiet move, not a second way to sacrifice.

**What counts as a real sacrifice.** Material is left or put where the opponent can win it, judged by **static exchange evaluation** with x-rays, with the first capture checked for legality. The opponent must win *more than the move itself just captured* (a rook that takes a knight and is taken by a knight, then taken back, is a trade). It isn't a sacrifice when the move rescues pieces, when the piece was trapped anyway, when every capture exposes an equal or bigger piece of the taker's, or when the same piece was already offered and declined on the opponent's previous move. A piece that can't be taken because taking it allows mate **is** a sacrifice (WintrChess says otherwise; Chess.com, and every player, call it brilliant).

### 3.5 Accuracy

Chess.com doesn't publish its accuracy formula, so ours is **fitted to Chess.com's output**:

- per move, Lichess's formula with a steeper decay: `103.1668 · e^(−0.07 · Δwin%) − 3.1669`;
- per player, the plain mean over their moves (forced moves left out);
- then a linear map onto Chess.com's scale: `1.444 · x − 43.3`.

On 46 games that Chess.com had reviewed (fitted on half, tested on the other half), the mean gap to Chess.com's own accuracy is **3.3–4.1 points** with a correlation of 0.89. Lichess's own aggregation gives a 7.5-point gap and a 0.66 correlation on the same games. The tools to refit it are in `scripts/eval/`.

### 3.6 Performance rating

Under each player's accuracy the review says what rating they **played like** in this game (`src/lib/review/performance.ts`). Chess.com describes its own number as "comparing the quality of your moves to what is expected from a player at your rating level", and says it averages out to the player's rating over time. Ours does the same with the game's accuracy:

- **Expected accuracy at each rating** comes from 36,600 rated games that Chess.com reviewed (its public API gives both accuracies, both ratings and the time class): players of every level sampled from the public country lists, plus top players' blitz and bullet games. Accuracy rises fast up to a rating of about 650 and steadily after that, so the curve is two straight pieces, one per time class (rapid at 1200: 72.9; at 2000: 79.2). Daily games use rapid's curve, 1.3 points higher.
- **The level** of a game is the rating whose expected accuracy equals the game's accuracy.
- **Performance = rating + 0.35 × (level − rating)**, rounded to 50. A game played exactly as accurately as that rating usually plays gives the rating back.

One game says only so much about a player, which is why it counts for 0.35 and not in full. That weight is a judgement: on the same games, the gap between the two players' performances predicts the result best at about 0.5 and nearly as well from 0.4, and at 0.35 the middle half of games land between roughly 200 below and 300 above the player's rating.

A side with no rating in the PGN is compared with its opponent's rating; when neither has one, with the level of the game itself. Lichess ratings run about 200 points above Chess.com's at club level, so a Lichess game's level is moved onto Lichess's scale first (approximately). A side with fewer than eight scored moves gets no number. `scripts/eval/fit-performance.py` refits the curves from `scripts/eval/fetch-corpus.mjs`'s games.

It is an estimate from accuracy alone, and accuracy depends on the game as well as the player: a short game or a quiet one scores higher than a long fight.

## 4. How a move is explained

When you select a move, the card first shows a quick explanation, then a deeper one after a second or two. The deeper one comes from the **reasoning engine** (`src/lib/reason`).

### 4.1 Board ideas

`boardIdeas` names what a move does, in chess terms, and weights each idea by how much it matters; ideas the engine's line actually uses weigh more:

- **Tactics:** forks, pins, skewers and discovered attacks. A tactic only counts if the attacking piece can't simply be taken: 11…Nc2+ is not a "fork" when Bxc2 removes the knight. Removing a defender, and traps.
- **Material**, in words ("wins the queen for a bishop"), counted at a settled point of the line; never claimed for a move the engine calls a mistake.
- **Lines and targets:** open and half-open files and what they aim at, the seventh rank, diagonals at the king, batteries.
- **King:** attacks, pawn storms, castling and its preparation, luft, stepping out of a line of fire.
- **Pieces:** outposts, centralisation, the worst piece activated, prophylaxis ("takes b4 away from the knight"), pressure on a target.
- **Pawns:** breaks and levers, passed pawns, damage to the opponent's structure, space.
- **Preparation:** the engine's next move for this side, when this move clears its path ("prepares …Qh6, offering a trade of queens").
- **Concessions**, shown as downsides: a loose piece, a weakened king, lost castling rights.

### 4.2 Engine probes

The reasoning engine runs a few small, targeted searches on top of the review:

- **The move's own threat:** let the mover move again (a "null move") and see what it would win. It only counts if the threat is new and concrete.
- **The opponent's threat before the move**, and whether this move deals with it (re-tested with `searchmoves`).
- **The refutation:** the opponent's best answer and what it wins or damages, counted from before the move so recaptures aren't called wins, plus lasting damage (doubled pawns, a broken king shelter, a lost bishop pair).
- **Why not the next best**, when the gap is real.

### 4.3 Line stories and previews

An engine line is told as a story: "After 22.Qe3 Qh6 23.Qxh6 Rxh6, the queens come off". It stops at a quiet point and counts material from before the explained move. Every line mentioned anywhere (threats, refutations, alternatives, plan timings, opening lines) carries the line itself; hovering or tapping the underlined moves opens a small board that plays it, move by move, and loops.

## 5. Why it's brilliant

A Brilliant label alone tells you nothing. For each Brilliant move, `explainSacrifice` (`src/lib/reason/sacrifice.ts`) answers the questions a player actually has, in up to five steps:

1. **What is given up.** The offered piece (or the pawn that offers itself), who can take it, and whether the move ignores a threat that was already there.
2. **What it does instead.** What it captures; the defensive job the captured piece had (the only guard of squares next to its king, the last bishop of a colour); the move's own threat; and the in-between case: "now Black can take only one of the two".
3. **If they take.** For each piece that can be taken, the opponent's best capture is searched (`searchmoves`), then the line is walked: our answer (which piece gets away, what it threatens or takes), up to two more forcing moves (checks, mate threats, captures, promotions, a pawn running on), and how it ends, counted from before the sacrifice: "ends up a piece ahead", "still two pawns down, but the attack is worth more", or mate.
4. **Their best defence**, if it isn't taking: "Black's best is to leave the rook alone and play…".
5. **Why not the obvious move.** Saving the attacked piece (using the review's own deeper second-best line when it is a saving move), or the best move without the sacrifice, with the reply that makes it worse.

The headline sums it up, e.g. "30.Bxf8!! ignores the attack on the rook on a4 and takes the bishop on f8 first. Black can take only one of the two, and either way White is winning." Defensive sacrifices get their own wording: "… gives up the rook to stay in the game: after it White holds the balance; anything else leaves White losing."

**How it was checked:**
- We collected every move our rules call Brilliant in 1,107 non-bullet games from 13 top Chess.com accounts (Hikaru, Magnus Carlsen, Fabiano Caruana, Wesley So, Daniel Naroditsky, Alireza Firouzja, Maxime Vachier-Lagrave, Nihal Sarin, Anish Giri, Gukesh D, Jan-Krzysztof Duda, Arjun Erigaisi, R Praggnanandhaa).
- That gave 213 moves, and we explained all of them.
- We read the explanations and fixed what read badly, as general rules.
- That reading also exposed false Brilliants (trades, dead-draw liquidations), which is why the "real sacrifice" and "better than playing it safe" rules above exist. The yardstick was first a 0.04 margin over the second-best move; it lost real sacrifices in level positions (where 0.04 is about 40 centipawns) and whenever the second-best move was a sacrifice too, so since 2026-10-10 a sacrifice is measured against the best quiet move instead (213 → 276 Brilliant moves in the corpus; the ones added were read and are real sacrifices).

## 6. Openings

There are two books:

- **Names:** the Lichess chess-openings dataset (CC0), 3,863 named lines.
- **Theory:** a master book built offline (`scripts/build-book.mjs`) from **1.84 million games between strong players**:
  - 12 months of over-the-board broadcasts, both players 2000+;
  - 6 months of the Lichess Elite Database, 2500+ against 2300+, no bullet.

  It holds 140,237 positions, each reached by at least 20 games, with up to 12 moves each and their results. It is 2.8 MB gzipped and loaded when a review starts.

A move is **theory** when strong players really choose it: at least 0.5% of the games in that position, or 25 games and 0.1%. It must also not be a move the engine calls a mistake, because popular online traps aren't theory. Positions are keyed by placement and side to move, so transpositions are recognised.

With the master book, Book lasts 7.9 plies on average on a club player's games, against 5.1 with the named lines alone. Book moves say how often strong players choose them and how they score afterwards; the move that leaves the book says what strong players play instead. The opening card sums up the whole opening. When the data simply runs out (too few games reached the position), it says "theory runs out here" instead of blaming the next move.

## 7. Position analysis and plans

Give it one position (FEN, hand setup, or a screenshot) and it shows why the engine prefers a side:

- **Board facts** (`src/lib/facts`): attacks and threats, pins, loose and trapped pieces, king safety, pawn structure (isolated, doubled, backward, passed pawns, holes, colour complexes, chains, majorities), space, piece activity and control. Each is a fact with squares and a tone, drawn on the board.
  - **A pin is only reported if it costs something now:** squares the pinned unit can't go to, or an attacked friend it can no longer take back on. A pawn pinned on f7 that couldn't move anyway isn't news.
  - **Piece activity counts pressure, not just room:** safe squares, plus enemy units a piece attacks or pins, plus squares it covers in the enemy half. A bishop pinning a pawn to the king has few safe squares but isn't "passive"; a bishop behind its own pawns has neither, and the text names what is in its way.
- **The commentary** (`src/lib/commentary`) reads those facts the way a player would. It is shown first:
  - **The kind of position:** the phase (and which endgame: rook, pawn, opposite-coloured bishops, queen and rook…), the centre (closed, open, mobile, under tension, fixed), the pawn structure when it has a name (Carlsbad, locked chains, isolated queen's pawn, hanging pawns, Maroczy bind, Stonewall, Benoni, open Sicilian, symmetrical, majorities on opposite wings), where the kings are (opposite wings, stuck in the centre), and its character (a critical moment where one move stands apart, a tactical position, a race, a manoeuvring game). Each comes with what it means for how the position is played. Structures are recognised from the pawns alone, for either colour: a test checks that every sample position reads the same with the colours swapped.
  - **What each side likes and doesn't like:** a handful of points, each with why it matters here. A weak pawn counts when it stands on a file the other side's rooks can use; thin king cover counts while enough attackers are on the board; space counts while there are pieces to feel it; in an endgame the king is read as a piece. Material is said in words ("the exchange for a pawn") and counted after an exchange the engine's line is in the middle of, so a piece about to be taken back isn't called a piece up.
  - **A few sentences** that tie it together: the verdict and what it rests on, and what the side to move is after.
- **Plans, by type:** attack the king, break in the centre, play on a wing, go after a weakness, improve a piece, trade pieces, pawn play, defend first. A plan says what feature of the position makes it the plan, how it is carried out on this board, and what the other side does about it: the minority attack in a Carlsbad, the lever against the base of a locked chain, a pawn storm when the kings are on opposite wings, blocking and then winning an isolated pawn, the king's walk to the pawns in an endgame.
  - **The engine decides which are real.** The plans its top lines actually play are marked and come first. For the side to move, a plan's first move is searched on its own with `searchmoves`: good now (within 0.35 of the best move), prepare first, or not now, with the reply that refutes it.
  - Where a plan starts with one concrete move (a pawn break, castling, a knight route, a rook to a file, a passed pawn), what that move does on the board is measured too (`src/lib/plans/cards.ts`): what speaks for it and against it, and a meter for attack, defence, long-term and risk.
  - Once the game is decided (a forced mate, or about 4.5 pawns), the losing side's plans stop being listed.
- **Best move:** a guided tour of the engine's first choice (what it does, what happens if an offer is taken, what it threatens, where it leads), followed by anything concrete on the board: loose pieces, pins, forks.
- **Moves:** the engine's candidate lines, "Why this move?" (the same reasoning engine as the review), "Why not?", a comparison, and "try it first".
- **Layers** you can stack on the board: threats, king safety, pawn structure, pieces, control, material.

Nothing in the commentary is written per opening or per position, and no language model writes it. Every sentence comes from a rule over the board or the engine's lines, and `src/lib/eval/commentary-report.test.ts` prints the whole commentary for positions from real games so the rules can be read against them.

## 7b. Puzzles from your own games

`/puzzles` takes several of a player's games (the latest ones by Chess.com or Lichess username, ticked from a list, or a pasted PGN with many games) and turns that player's mistakes into two things: what they get wrong most, and positions to practise on (`src/lib/puzzles`).

- **The games are reviewed in the browser,** one after another on the same engine pool and with the same labels as the review page, at Fast depth (12) with the sharp moments searched four plies deeper. About ten to twenty seconds a game on a computer.
- **A mistake** is a Mistake, Miss or Blunder of the chosen player. Each one is read from the engine's lines (`build.ts`):
  - **how** it went wrong: a chance not taken (*missed*), something the move let the opponent do (*allowed*), or ground lost with nothing won or lost on the spot (*slip*);
  - **what** it was: a mate, a piece left loose, a fork, pin or skewer, a defender removed, a pawn let through, another forcing win of material; or, for a slip, a won position let go, an opening slip, endgame technique, a quiet mistake. Material is counted along the line to a settled point, so a line that starts quietly and wins a piece three moves in is seen, and a capture that is taken back isn't.
- **The weaknesses** (`profile.ts`) are those mistakes grouped, costliest first by the winning chances given away, each with how often it happened, in how many games, when (the phase, and "with less than half a minute on the clock" when the PGN has clock times and most of them did), and what to do about it at the board.
- **A puzzle** needs one clear answer, so not every mistake makes one:
  - the position **before** the mistake ("find the move that was there"), when the best move stands at least 0.06 of winning chances above the next one (0.10 for a quiet mistake);
  - or, for something the player allowed, the position **after** it, played from the opponent's side ("show why it was a mistake"). A blunder often has no single right move, only a wrong one; seeing the shot from the other side is how it gets noticed next time.
  - The same move missed again a move or two later is one puzzle. A set holds at most 36, in an order that leads with the costliest weakness and takes turns.
- **Solving:** the answer is right; so is any other move the engine rates within 0.03 of it (it is searched on the spot), because a puzzle that rejects a second good move teaches the wrong thing. The move from the game is recognised and answered with what followed. Hints mark the piece, then the square; the answer can be shown; either way the line is then played out on the board with what it wins and what happened in the game.
- **The last set and the progress through it** are kept in the browser's local storage (`store.ts`), so coming back picks up where it stopped. Nothing is uploaded.

`src/lib/eval/puzzle-report.test.ts` prints every mistake of a player's games with how it was classified and the puzzle made from it, for reading against the games.

## 8. The board

The board (`BoardStage`) is a custom layer stack: 64 squares, overlays (fills, rings, pulses, hatching), file and rank bands, sliding pieces, SVG arrows (knight arrows bend like the knight), badges and a label stamp.

`PlayBoard` adds play and drawing:

- **Play moves** by clicking a piece and then a square, or by dragging. A promotion asks which piece. In the analysis, moves played from the analysed position are explained; moves inside a line continue the line. In the review, see side lines below.
- **Side lines in a review** (`lib/review/lines.ts`, `useLineAnalysis`): playing the game's own move just advances the game. Any other move starts a side line from that position, shown in the move list under the game move it replaces; playing on extends it, playing a move a line already has steps into it, and a different move inside a line starts a sibling that shares the moves before it. Each side-line position gets the same search as the game's (two lines at the review's depth, on an engine of its own, fresh hash), and the moves are labelled by the game's own classifier (`classifyLine`): the opponent's game move before the line counts as the move before (a declined sacrifice, the error a Miss failed to punish), the opening book carries on if the game was still in book there, and tactical labels get the game's second pass (four plies deeper, plus the quiet move behind a sacrifice). Selecting a side-line move shows its label, card and explanation like a game move; ← → walk the line, Esc goes back to the game, × removes a line. Engine lines and explanation lines you're previewing become side lines too when you play on from them.
- **On touch screens** a finger drags a piece only when it lands on a piece that can move; anywhere else on the board, a swipe up or down scrolls the page. The eval graph under the board works the same way: a tap or a sideways drag picks a move, and a vertical swipe just scrolls.
- **Draw** with right-click on a square (a circle) or right-drag (an arrow). The colours match Lichess: green by default, Shift red, Alt blue, Shift+Alt yellow. The same shape again removes it, and a left click clears them all.
- **Engine lines next to the board:** the top three lines for whatever position is shown, updating live as the search deepens, on a worker of their own. Click any move in a line to play it to there; hover a line to see its first move.
  - **The panel never changes height:** it always has three one-line rows (a faint bar marks a line still on its way), it only shows complete sets of lines (mid-search Stockfish reports them one at a time), and it updates at most four times a second. In a review, the review's own deeper lines stay up until the live search is at least as deep.
  - **The move card glides:** when an explanation changes length, the card's height animates once, so the cards below don't jump. While a deeper explanation is on its way, the card may grow but not shrink.
- **The review on a phone** is one column ordered for stepping through a game: a strip of the game's moves (the current one kept in the middle), the board, then the move's card, the engine lines, the graph, key moments, the opening and the rest. The step buttons sit in a bar fixed at the bottom of the screen, in reach of the thumb, with the review's progress along its top edge.

## 9. Reading a screenshot

Screenshots are read **on the device**; nothing is uploaded:

1. **Find the board.** Candidate grids come from alternating-edge combs at three scales and are scored by X-corner lattice fit and light/dark alternation. A square-cell constraint rejects text and move lists. No manual cropping is needed.
2. **Read the squares.** Two small CNNs (217k parameters each, float16 weights, about 430 KB each) classify the 64 squares, trained on synthetic renders of open-source piece sets. Look-alike voting and king/pawn rules clean up the result.
3. **Guess the orientation,** with a one-click swap.

On a held-out set of real game screenshots: **98.5% of squares** right, and 53 of 61 boards exactly right. An optional cloud reader (a vision model, configured by the host) exists for angled photos of physical boards.

## 10. Speed and loading

- **The loading screen is the logo animation, played whole.** The logo waits on its first frame until the page has hydrated and the browser is drawing smoothly; a phone can spend seconds running scripts before it paints, and an animation started earlier would play unseen and appear already finished. Then it plays from start to end, and only after that does the home page's 3D stage start loading and compiling its shaders, under the finished logo. The veil lifts once the logo has played and frames are smooth again (eight in a row under 34 ms); the stage fades in when it's ready, behind text that is already there. Caps keep it from ever hanging; without JavaScript the logo plays at once and CSS lifts the veil. Page changes play a quicker version the same way.
- **Measured:** first paint in 0.46 s and 21 ms of total blocking time on the production build (with WebGL off).
- **The 3D stage** (`HeroStage`, plain three.js) is Poly Haven's CC0 marble "Chess Set" in a dark room. At the top of the page one white knight floats, huge, beside the hero's text; scrolling sets it down on g1 while the camera pulls back to the whole board, which stays pinned while a reviewed game replays on it: the game the home page features (`heroGame`, picked by rule from the published reviews: the most different labels, then a classical over-the-board game, a decisive one, the stronger players, the shorter game), shown through one move of every label it has (where theory ends for Book, the costliest of each error, a sacrifice that isn't a capture for Brilliant, a lively piece move for the other good labels), with the review's sentence for each. The pieces glide straight to the position before each of those moves, the move is played slowly and held, longer for a longer sentence, with the label's badge over the piece, the square lit in the label's colour and the sentence as a subtitle, while the label scale beside the board lights the same label; pointing at a label in the scale (hover, keyboard focus or a tap) plays that label's move and holds it. At the end the pieces rewind and it loops. `scripts/bake-set.py` packs the six piece meshes and the board into 160 KB (quantized, delta-coded, gzipped) plus 330 KB of WebP textures, loaded after the logo has played. One spotlight with a shadow map, an orange rim light, drifting dust; it draws only while on screen, and with reduced motion or without WebGL the page shows the review preview and the label scale instead.
- **Light and dark themes:** the site is dark until the visitor picks light with the switch in the top bar. The home and landing pages follow it too: in the dark theme the 3D stage is a dark room with White's knight floating under a spotlight; in the light one it is a bright room, the page's own colour, with Black's knight, seen from Black's side, so the piece stands out either way. The choice is kept in the browser and applied by a tiny script in the page's head before anything is drawn, so the page never flashes the wrong theme. Boards, the eval bar and the graph keep the same colours in both.
- **Heavy data is loaded lazily:** the opening book only for reviews, the CNN weights only for photos.

## 11. Privacy and security

- **No accounts or cookies, and nothing you bring is stored** unless you share it. Imported games and photos never leave the browser, except that Chess.com and Lichess usernames and game links go through our proxy to those sites. The last username looked up, when its list was last seen and the ids of the games reviewed from it are kept in the browser's local storage (`src/lib/review/player.ts`), so coming back lists that player's latest games at once, with the ones played since marked new; "Not you?" under the list forgets them. The last puzzle set made on `/puzzles` (positions from the visitor's games, the weaknesses found and how each puzzle went) is kept there too (`src/lib/puzzles/store.ts`), until "Delete it" on that page or a new set replaces it. The game on the review page is kept in that browser tab's session storage (`src/lib/review/kept.ts`) so a reload shows it again; it is never sent anywhere and is gone when the tab closes. A game you review on `/review` is also kept in a history in the browser's IndexedDB (see "Game history" below).

### Game history

The games a visitor reviews on `/review` are kept in a history (the `games` store of the browser's IndexedDB under `wtp-history`, `src/lib/history/`). A record holds the game's PGN, the side it was viewed from, the depth the review was searched at, the packed finished review (so opening it again skips the engine), when it was reviewed and a summary of the facts a row shows (players, Elo, result, opening, accuracies, label counts). A game's id is a hash of its normalised PGN, headers included, so the same game written down by two sources (Chess.com's API and the extension's page fill in different headers) can hash twice; the record therefore also carries a substance key — the starting position, both players' names and the moves, with no headers, date or result — and saving and importing match on the id or the key, so the same game stays one row whichever source it came from. A re-review keeps the deeper analysis: a record's depth is never lowered, a review replaces a record without one, and at the same depth the newer review wins unless it is the very same packed review (a game opened from the history), when only the visit is noted. Nothing is sent to a server; shared reviews (`/r/<id>`), published games and position analysis are never saved. The history page (`/history`, `HistoryView.tsx`) lists the records newest first, opens and deletes them, clears the whole history, and exports or imports a JSON file (`whatsthisposition-history-YYYY-MM-DD.json`) — the file is the only way records move between browsers or devices, and the import side treats the file as untrusted input: every field is checked, a record that doesn't parse is skipped, and an import never deletes what the history already holds. A blocked store (a private window, site data refused) never breaks or delays a review: the page asks the database itself whether it can keep a history, rather than whether IndexedDB exists, and says so when it can't.
- **Share review** (`ShareReview.tsx`, `POST /api/share`, `src/lib/server/shares.ts`) is the one exception, and only on request: it stores the game's PGN, the packed finished review and a preview summary (`src/lib/review/shareCard.ts`, re-checked on the server) for a year in the same Redis database, under an id made from the content, and answers a public link `/r/<id>`. The page opens the review without running the engine again, isn't indexed (`noindex`), and previews as a 1200×630 card drawn with `next/og` (`src/lib/server/reviewCard.tsx`). The route accepts only this site's pages, 20 links a minute per address and 256 KB; the PGN must parse and the review must have one analysis per position at the stated depth.
- **Usage is counted anonymously,** so the owner knows how many people use the site, and how it works for them (`src/lib/usage.ts`, `src/lib/stats/`, `src/lib/server/usage.ts`, the owner-only dashboard at `/stats`). The browser sends the kind of use and where it started ("review", "chesscom"), the page it happened on (shared reviews' ids are dropped: they all count as `/r/*`), the channel the visit came from (such as "google" or "reddit", read from the link's `?ref=`/`utm_source=` tag or the referring host by `src/lib/channel.ts`, never the referring address), and for each page load a few coarse classes of the device (window-width band, touch or mouse, theme, processor-thread band, memory and connection class where Chromium reports them, pixel density, installed app or tab), how many seconds its pages were visible, how fast it loaded (Web Vitals) and how long a finished review took, and for an error the kind of error ("TypeError") and its file, line and column in the site's own minified scripts (`ERROR_WHERE` in `src/lib/stats/fields.ts`; never the message, which can name a move or a player): never the game, position, photo or username, and never a time stamp of its own. The server adds what the request itself says, reduced to classes: device type, system and browser family from the user agent, and the country, region, city and local time zone that the host (Vercel) derives from the IP address, plus the browser's first language. It counts all of it per UTC hour in a Redis database (Upstash, from the Vercel Marketplace). To tell people apart it computes a keyed hash of the month, IP address and browser and adds it only to HyperLogLogs, which estimate how many distinct members they've seen without storing any; the IP and the hash are never stored, and one month's hash can't be linked to the next (until 2026-10-22 it changed daily). Do Not Track and Global Privacy Control turn counting off; bots and headless browsers aren't counted; previews and local runs count separately from the real site. One number from it is public: the home page shows how many games have been reviewed so far (every review started on the site, not shared or published reviews being opened; `GET /api/reviewed`, `src/lib/server/reviewTotal.ts`: a counter each review adds one to, plus the reviews counted before it, summed once from the counts; the page asks every 5 seconds while it's visible, on screen and in use, and the CDN keeps each answer for 4 seconds). A daily job sums up finished days and reads two public numbers: the extension's users and rating on its store page, and the repository's stars on GitHub. Page views also go to Vercel Web Analytics, which is cookieless and keeps no personal identifiers.
- **A strict Content Security Policy:** everything loads from our own origin. There are no third-party scripts; even the Buy Me a Coffee button is drawn natively.
- **Other security headers:** HSTS, `X-Frame-Options: DENY`, nosniff, a restrictive Permissions-Policy.
- **The API routes:**
  - are rate-limited per visitor;
  - validate usernames and game links (which also prevents server-side request forgery to other hosts);
  - can't be used to reach other sites.
- **Secrets** (only for the optional cloud reader) stay on the server.

## 12. How we know it works

- **Tests** (`npm test`): PGN parsing, the labels, static exchange evaluation and sacrifices, the opening books, accuracy, the reasoning engine, the sacrifice explainer, line previews, the engine client, and real Stockfish reviews of unrelated famous games. They run in CI on every push.
- **Real-game loops** (`scripts/eval/README.md`): explanation reports on a club player's games (Chess.com account "Ay7u"), the top-player Brilliant corpus, accuracy against Chess.com's numbers, and book coverage. The rule throughout: fix the rule in general terms, then check it on games not yet read.

## 13. Limitations

- **The engine is the lite single-threaded build,** so reviews reach depth 12–18 in a few seconds per game. Server-side analysis on other sites goes deeper, and very deep combinations can be labelled differently.
- **Our labels won't always match Chess.com's.** Chess.com uses a stronger server engine and unpublished details; our rules are documented and the same for everyone.
- **Explanations are template-based English.** They read well on the 213-move Brilliant corpus but can be clumsy on unusual positions. Great ("only move") moves don't yet get the step-by-step treatment.
- **The position commentary knows the common structures, not all of them.** A position with none of the named pawn structures gets the general read (centre, kings, pieces) without a structure's plans, and plans that take many quiet moves are only engine-checked by their first move.
- **The performance rating is an estimate from accuracy alone,** fitted on Chess.com games. One game can land several hundred points from the player's rating, and Lichess games rely on an approximate conversion between the two sites' ratings.
- **The opening book is a subset:** 1.84M strong-player games, not every game ever played.
- **The board can't be played with the keyboard yet,** and the analysis board keeps no move history across sessions (a game reviewed on `/review` is kept in the browser's history, see §11).

## 14. Reviewed games

`/games` publishes strong players' recent games, reviewed exactly as a visitor's game would be. A daily GitHub Actions job (`.github/workflows/content.yml`) runs two opt-in steps of `src/lib/content/publish.test.ts`:

- **Pick** (`src/lib/content/sources.ts`): finished games of the last four days from Lichess broadcasts of tier 4 and 5 events (both players 2400+, at least 20 moves, two per event), and the last three days' rated blitz and rapid games of the top five on Chess.com's blitz and rapid leaderboards (opponent 2600+, at least 25 moves, one per player). Stronger pairings rank first; a decisive game counts 50 points more. Games already published are left out. No game or player is named in the rules.
- **Review**, one Stockfish process per core: `runReview` at Thorough (18, a preset, so the page's "Step through every move" shows the same review without the engine), the opening book with master statistics, accuracy, then the key moments (every Brilliant and Great move, then the costliest mistakes, up to eight) explained by the review card's story and the reasoning engine. Errors keep only the verdict, the punishing reply and the better move, since the reasoning engine describes what a move intends. Each game becomes `content/games/<slug>.json` (`GameRecord`, `src/lib/content/games.ts`), about 10–25 KB.

The pages are static: `/games` (newest first), `/games/[slug]` (the article: card, accuracies, label counts, key moments, opening, every move, links to the source and to other games; Article and BreadcrumbList JSON-LD), `/games/[slug]/review` (the app on the finished review; `noindex`, canonical to the article) and the card (`opengraph-image`, the same drawing as shared reviews). The job builds the site before committing, and the push deploys it.

