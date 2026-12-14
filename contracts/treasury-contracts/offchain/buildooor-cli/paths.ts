/**
 * Where the CLI looks for the files that belong to the project rather than to
 * the current directory: `.env`, `.env.local` and `metadata.json`.
 *
 * The blaze CLI resolves `metadata.json` against the cwd, which means running
 * it from anywhere but `offchain/` silently starts from an empty registry (and
 * creates a stray file, since it opens with the `a+` flag). Anchoring to the
 * project root instead makes `bun buildooor-cli/cli.ts` and
 * `cd buildooor-cli && bun cli.ts` behave identically.
 *
 * Kept dependency-free so `load-env` can use it before anything else loads.
 */

import { existsSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

/**
 * The nearest ancestor containing a `package.json` — the offchain root, whether
 * this runs from source (`buildooor-cli/`) or from the bundle
 * (`dist/buildooor-cli/`). Falls back to the cwd.
 */
export function projectRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

/** Resolves a project-level file name against the project root. */
export function resolveFromProjectRoot(fileName: string): string {
  return path.join(projectRoot(), fileName);
}
