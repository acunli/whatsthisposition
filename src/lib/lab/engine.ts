/**
 * Engines for the explanation lab: native Stockfish processes (much faster than the lite WASM
 * build, one thread each so results are reproducible), a pool that spreads searches over them,
 * and a cache in front so every search is run once, ever.
 *
 * The cache key is the one the eval reports already use (`fen|depth|multipv|searchmoves`), so
 * their cached lite-engine searches (scripts/eval/out/miss-cache-*.jsonl) answer the lab too.
 */
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { Searcher, SearchRequest } from "../deep/deep";
import { EngineClient, type EngineLine } from "../engine/client";
import { JsonlStore } from "./store";

export interface NativeEngine {
  search: Searcher;
  close(): void;
}

/**
 * The native Stockfish on PATH. `npm run` puts node_modules/.bin first, where the site's WASM build
 * also answers to `stockfish` (several times slower): skip those folders.
 */
export function stockfishBin(): string {
  if (process.env.LAB_STOCKFISH) return process.env.LAB_STOCKFISH;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir || dir.includes("node_modules")) continue;
    const f = join(dir, "stockfish");
    try {
      accessSync(f, constants.X_OK);
      return f;
    } catch {
      // not here
    }
  }
  return "stockfish";
}

export function nativeEngine(bin = stockfishBin(), hashMb = 32): NativeEngine {
  const p = spawn(bin, [], { stdio: ["pipe", "pipe", "ignore"] });
  let buf = "";
  let onLine: (l: string) => void = () => undefined;
  let onError: (m: string) => void = () => undefined;
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (d: string) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (l) onLine(l);
    }
  });
  p.on("error", (e) => onError(String(e)));
  p.on("exit", (c) => onError(`stockfish exited (${c})`));
  const client = new EngineClient(
    {
      post: (c) => p.stdin.write(c + "\n"),
      onLine: (cb) => (onLine = cb),
      onError: (cb) => (onError = cb),
      terminate: () => p.kill(),
    },
    { initTimeoutMs: 20_000 },
  );
  p.stdin.write(`setoption name Threads value 1\nsetoption name Hash value ${hashMb}\n`);
  const search: Searcher = async (r) => {
    await client.ready;
    const s = await client.analyze({ fen: r.fen, depth: r.depth, multipv: r.multipv ?? 1, searchmoves: r.searchmoves, fresh: r.fresh ?? true, nodes: r.nodes }).promise;
    return s.lines;
  };
  return {
    search,
    close: () => {
      p.removeAllListeners("exit");
      p.stdin.write("quit\n");
      setTimeout(() => p.kill(), 500).unref();
    },
  };
}

/** A pool of engines behind one Searcher: each search goes to the engine with the least work queued. */
export function enginePool(n: number, make: () => NativeEngine = () => nativeEngine()): { search: Searcher; searchers: Searcher[]; close(): void } {
  const engines = Array.from({ length: n }, make);
  const load = engines.map(() => 0);
  const run = (i: number): Searcher => async (r) => {
    load[i]++;
    try {
      return await engines[i].search(r);
    } finally {
      load[i]--;
    }
  };
  const runners = engines.map((_, i) => run(i));
  const search: Searcher = (r) => {
    let best = 0;
    for (let i = 1; i < n; i++) if (load[i] < load[best]) best = i;
    return runners[best](r);
  };
  return { search, searchers: runners, close: () => engines.forEach((e) => e.close()) };
}

export const searchKey = (r: SearchRequest) => `${r.fen}|${r.depth}|${r.multipv ?? 1}|${(r.searchmoves ?? []).join(",")}`;

export interface CacheStats {
  hits: number;
  misses: number;
}

/**
 * The same Searcher, answered from the cache when it can. Concurrent identical requests share
 * one search. `offline` refuses to search (throws), for runs that must not touch the engine.
 */
export function cachedSearcher(inner: Searcher | null, store: JsonlStore<EngineLine[]>, stats: CacheStats = { hits: 0, misses: 0 }, offline = false): Searcher {
  const pending = new Map<string, Promise<EngineLine[]>>();
  return (r) => {
    const k = searchKey(r);
    const hit = store.get(k);
    if (hit) {
      stats.hits++;
      return Promise.resolve(hit);
    }
    const p = pending.get(k);
    if (p) return p;
    if (offline || !inner) return Promise.reject(new Error(`not cached: ${k}`));
    stats.misses++;
    const q = inner(r).then((v) => {
      store.set(k, v);
      pending.delete(k);
      return v;
    });
    pending.set(k, q);
    return q;
  };
}
