#!/usr/bin/env node

/**
 * Recomputes the `script_data_hash` of a serialized transaction and writes it
 * back, changing nothing else.
 *
 * The hashing itself lives in `./script-data-hash.ts`; this is the CLI around
 * it. Before writing, it re-encodes the *unmodified* parse and checks that it
 * reproduces the input byte for byte — so any difference in the output is
 * provably the script data hash and nothing else. If that check fails it
 * refuses rather than hand back a transaction whose other fields may have
 * shifted.
 *
 * Usage:
 *   bun run buildooor-cli/utils/fix-script-data-hash.ts [options]
 *
 *   --file <path>        transaction envelope to fix (default: tx.unsigned at
 *                        the project root)
 *   --languages <list>   comma-separated plutus versions to build the language
 *                        views from, e.g. "v3" or "v1,v3". Defaults to the
 *                        versions found in the witness set, or v3 when the
 *                        transaction only uses reference scripts (their
 *                        language is not visible without resolving them).
 *   --dry-run            report what would change without writing
 */

import "../load-env";

import { Cbor } from "@harmoniclabs/buildooor";
import { fromHex, toHex } from "@harmoniclabs/uint8array-utils";
import { readFile, writeFile } from "fs/promises";

import { resolveFromProjectRoot } from "../paths";
import { BlockfrostProvider } from "../providers/blockfrost";
import {
  computeScriptDataHash,
  currentScriptDataHash,
  languageViewsFor,
  languagesInWitnessSet,
  parseTx,
  txWithScriptDataHash,
  type TPlutusVersion,
} from "./script-data-hash";

interface IOptions {
  file: string;
  languages?: TPlutusVersion[];
  dryRun: boolean;
}

function usage(): string {
  return [
    "Recompute a transaction's script_data_hash, changing nothing else.",
    "",
    "  --file <path>       envelope to fix (default: tx.unsigned at the project root)",
    "  --languages <list>  plutus versions for the language views, e.g. v3 or v1,v3",
    "  --dry-run           report what would change without writing",
  ].join("\n");
}

function parseArgs(argv: string[]): IOptions {
  const opts: IOptions = {
    file: resolveFromProjectRoot("tx.unsigned"),
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--file":
      case "-f":
        opts.file = argv[++i];
        if (!opts.file) throw new Error("--file needs a path");
        break;
      case "--languages":
      case "-l": {
        const raw = argv[++i];
        if (!raw) throw new Error("--languages needs a value, e.g. v3");
        opts.languages = raw.split(",").map((v) => {
          const version = v.trim().toLowerCase();
          if (version !== "v1" && version !== "v2" && version !== "v3") {
            throw new Error(`unrecognized plutus version ${JSON.stringify(v)}`);
          }
          return version;
        });
        break;
      }
      case "--dry-run":
      case "-n":
        opts.dryRun = true;
        break;
      case "--help":
      case "-h":
        console.log(usage());
        process.exit(0);
        break;
      default:
        throw new Error(`unrecognized argument ${JSON.stringify(argv[i])}`);
    }
  }

  return opts;
}

void (async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const envelope = JSON.parse(await readFile(opts.file, "utf-8"));
  if (typeof envelope.cborHex !== "string") {
    throw new Error(`${opts.file} has no "cborHex" field`);
  }

  const parsed = parseTx(fromHex(envelope.cborHex));

  // Only edit a transaction we can reproduce exactly, so the diff is provably
  // confined to the one field.
  if (toHex(Cbor.encode(parsed.tx)) !== envelope.cborHex.toLowerCase()) {
    throw new Error(
      "re-encoding this transaction does not reproduce its original bytes, so " +
        "patching it would change more than the script data hash. Refusing.",
    );
  }

  const inWitnessSet = languagesInWitnessSet(parsed.witnesses);
  const languages =
    opts.languages ?? (inWitnessSet.length > 0 ? inWitnessSet : ["v3"]);

  if (!opts.languages && inWitnessSet.length === 0) {
    console.log(
      "No inline plutus scripts in the witness set (a reference script's " +
        "language is not visible without resolving it), assuming PlutusV3. " +
        "Override with --languages.",
    );
  }

  const key = process.env.BLOCKFROST_KEY;
  if (!key) {
    throw new Error(
      "BLOCKFROST_KEY is required: the language views are built from the " +
        "current protocol cost models.",
    );
  }
  const pp = await new BlockfrostProvider(key).getProtocolParameters();

  // Only the hash is recomputed here. To also re-evaluate the redeemer budgets
  // and the fee — which needs a full TxBuilder pass — use ./rebuild-tx.ts.

  const computed = computeScriptDataHash(
    parsed.witnesses,
    languageViewsFor(pp.costModels, languages),
  );
  if (computed === undefined) {
    throw new Error(
      "this transaction has neither redeemers nor datums, so it must not carry " +
        "a script data hash at all",
    );
  }

  const current = currentScriptDataHash(parsed.body);
  const currentHex = current ? toHex(current.buffer) : undefined;

  console.log(`file:        ${opts.file}`);
  console.log(`languages:   ${languages.join(", ")}`);
  console.log(`current:     ${currentHex ?? "(absent)"}`);
  console.log(`recomputed:  ${toHex(computed)}`);

  if (currentHex === toHex(computed)) {
    console.log("\nAlready correct; leaving the file untouched.");
    return;
  }

  const nextCborHex = toHex(
    Cbor.encode(txWithScriptDataHash(parsed, computed)),
  );

  if (
    currentHex !== undefined &&
    nextCborHex.length !== envelope.cborHex.length
  ) {
    throw new Error(
      "patched transaction changed length; refusing to write. This should not " +
        "happen when replacing an existing hash.",
    );
  }

  if (opts.dryRun) {
    console.log("\n--dry-run: not writing.");
    return;
  }

  await writeFile(
    opts.file,
    `${JSON.stringify({ ...envelope, cborHex: nextCborHex }, null, 2)}\n`,
    "utf-8",
  );
  console.log(`\nWrote ${opts.file}.`);
})();
