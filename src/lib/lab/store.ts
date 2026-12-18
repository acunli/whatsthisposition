/**
 * Append-only JSON-lines key-value files, for the explanation lab's caches (engine searches,
 * referee facts, samples). Several files can be read; new entries go to one. A crash loses at
 * most the line being written, so every long job can resume where it stopped.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export class JsonlStore<T> {
  private map = new Map<string, T>();
  readonly file: string;

  constructor(file: string, extra: string[] = []) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
    for (const f of new Set([...extra, file])) {
      if (!existsSync(f)) continue;
      for (const line of readFileSync(f, "utf8").split("\n")) {
        if (!line) continue;
        try {
          const r = JSON.parse(line) as { k: string; v: T };
          this.map.set(r.k, r.v);
        } catch {
          // A line cut short by a crash: skip it.
        }
      }
    }
  }

  get size() {
    return this.map.size;
  }
  has(k: string) {
    return this.map.has(k);
  }
  get(k: string): T | undefined {
    return this.map.get(k);
  }
  set(k: string, v: T) {
    this.map.set(k, v);
    appendFileSync(this.file, JSON.stringify({ k, v }) + "\n");
  }
  values(): T[] {
    return [...this.map.values()];
  }
  entries(): [string, T][] {
    return [...this.map.entries()];
  }
}

/** Plain JSON-lines records (no keys), e.g. the owner's feedback. */
export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as T];
      } catch {
        return [];
      }
    });
}

export function appendJsonl(file: string, v: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(v) + "\n");
}

/** A short stable hash (cyrb53) of a string, as hex. */
export function hash(s: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}
