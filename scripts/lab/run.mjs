#!/usr/bin/env node
/**
 * Runs the explanation lab (src/lib/lab): bundles its entry with esbuild (so the `@/` imports and
 * the site's own code work in plain Node) and runs it with the same arguments.
 *   npm run lab -- score --split val
 * The bundle goes to scripts/eval/out/lab/.build (gitignored with the rest of scripts/eval/out).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { build } from "esbuild";

const dir = process.env.LAB_DIR ?? "scripts/eval/out/lab";
const outdir = `${dir}/.build`;
mkdirSync(outdir, { recursive: true });
await build({
  entryPoints: ["src/lib/lab/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: `${outdir}/lab.mjs`,
  tsconfig: "tsconfig.json",
  external: ["stockfish"],
  sourcemap: "inline",
  logLevel: "warning",
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
const r = spawnSync(process.execPath, ["--enable-source-maps", `${outdir}/lab.mjs`, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(r.status ?? 1);
