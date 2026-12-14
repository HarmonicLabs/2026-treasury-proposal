#!/usr/bin/env node

/**
 * Submits a signed transaction to the chain via Blockfrost.
 *
 * `submit-tx.sh` in this directory does the same POST with curl; this adds the
 * checks worth having in front of an irreversible mainnet submission, and
 * refuses rather than submits when any of them fail:
 *
 *  - every required signer has a matching vkey witness (the usual failure for
 *    a multisig transaction assembled from separate signatures — the chain
 *    rejects it with `MissingVKeyWitnesses` after you have already spent the
 *    round trip);
 *  - the validity interval has not expired, so the transaction can still be
 *    accepted at the current slot;
 *  - the transaction is under the protocol's size limit.
 *
 * It then prints what the transaction actually does — hash, fee, and every
 * output — and asks for confirmation before submitting.
 *
 * Usage:
 *   bun run utils/submitTx.ts [options]
 *
 *   --file <path>   signed transaction envelope
 *                   (default: tx.signed.complete at the offchain root)
 *   --dry-run       run every check and print the summary, submit nothing
 *   --yes           skip the confirmation prompt (for non-interactive use)
 */

import "../buildooor-cli/load-env";

import { Cbor, CborArray, CborBytes, CborMap } from "@harmoniclabs/buildooor";
import { blake2b_224, blake2b_256 } from "@harmoniclabs/crypto";
import { fromHex, toHex } from "@harmoniclabs/uint8array-utils";
import { confirm } from "@inquirer/prompts";
import { readFile } from "fs/promises";

import { resolveFromProjectRoot } from "../buildooor-cli/paths";
import { BlockfrostProvider } from "../buildooor-cli/providers/blockfrost";
import {
  BODY_KEY,
  bodyUInt,
  decodeOutputs,
  requiredSigners,
  unwrapSet,
} from "../buildooor-cli/utils/decode-tx";
import { mapEntry, parseTx } from "../buildooor-cli/utils/script-data-hash";

/** `vkeywitness` is key 0 of the witness set. */
const VKEY_WITNESS_KEY = 0;

interface IOptions {
  file: string;
  dryRun: boolean;
  yes: boolean;
}

function usage(): string {
  return [
    "Submit a signed transaction via Blockfrost, after checking it.",
    "",
    "  --file <path>   signed envelope (default: tx.signed.complete at the offchain root)",
    "  --dry-run       run the checks and print the summary, submit nothing",
    "  --yes           skip the confirmation prompt",
  ].join("\n");
}

function parseArgs(argv: string[]): IOptions {
  const opts: IOptions = {
    file: resolveFromProjectRoot("tx2.signed.complete"),
    dryRun: false,
    yes: false,
  };

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--file":
      case "-f": {
        const value = argv[++i];
        if (!value) throw new Error("--file needs a path");
        opts.file = value;
        break;
      }
      case "--dry-run":
      case "-n":
        opts.dryRun = true;
        break;
      case "--yes":
      case "-y":
        opts.yes = true;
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

const ada = (lovelace: bigint) =>
  `${(Number(lovelace) / 1_000_000).toLocaleString("en-US", {
    maximumFractionDigits: 6,
  })} ADA`;

/**
 * The key hash behind each vkey witness. A witness is `[vkey, signature]`, and
 * the hash the ledger matches against `required_signers` is blake2b-224 of the
 * 32-byte public key.
 */
function witnessKeyHashes(witnesses: CborMap): string[] {
  const set = unwrapSet(mapEntry(witnesses, VKEY_WITNESS_KEY));
  return (set?.array ?? []).map((witness) => {
    if (
      !(witness instanceof CborArray) ||
      !(witness.array[0] instanceof CborBytes)
    ) {
      throw new Error("malformed vkey witness");
    }
    return toHex(Uint8Array.from(blake2b_224(witness.array[0].buffer)));
  });
}

void (async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const envelope = JSON.parse(await readFile(opts.file, "utf-8"));
  if (typeof envelope.cborHex !== "string") {
    throw new Error(`${opts.file} has no "cborHex" field`);
  }

  const key = process.env.BLOCKFROST_KEY;
  if (!key) throw new Error("BLOCKFROST_KEY is required (env or .env.local)");

  const provider = new BlockfrostProvider(key);
  const parsed = parseTx(fromHex(envelope.cborHex));
  const { body, witnesses } = parsed;

  // the transaction id is blake2b-256 of the body alone
  const txHash = toHex(Uint8Array.from(blake2b_256(Cbor.encode(body))));
  const sizeBytes = envelope.cborHex.length / 2;

  console.log(`file:      ${opts.file}`);
  console.log(`network:   ${provider.network}`);
  console.log(`tx hash:   ${txHash}`);
  console.log(`size:      ${sizeBytes} bytes`);
  console.log(`fee:       ${ada(bodyUInt(body, BODY_KEY.fee) ?? 0n)}`);

  console.log("outputs:");
  for (const [index, out] of decodeOutputs(body).entries()) {
    console.log(
      `  [${index}] ${ada(out.value.lovelaces).padStart(18)}  ${out.address.toString()}${out.datum ? "  (with datum)" : ""}`,
    );
  }

  const failures: string[] = [];

  // ---- every required signer must have witnessed ---------------------------
  const required = requiredSigners(body);
  const signed = new Set(witnessKeyHashes(witnesses));
  console.log(
    `signers:   ${signed.size} witness(es) for ${required.length} required signer(s)`,
  );
  for (const signer of required) {
    const ok = signed.has(signer);
    console.log(`  ${ok ? "signed  " : "MISSING "} ${signer}`);
    if (!ok) failures.push(`required signer ${signer} has not signed`);
  }

  // ---- the validity interval must still be open ----------------------------
  const currentSlot = provider.unixToSlot(Date.now());
  const validFrom = bodyUInt(body, BODY_KEY.validityStart);
  const validUntil = bodyUInt(body, BODY_KEY.invalidHereafter);
  if (validFrom !== undefined || validUntil !== undefined) {
    console.log(
      `validity:  ${validFrom ?? "-"} .. ${validUntil ?? "-"} (current slot ${currentSlot})`,
    );
  }
  if (validFrom !== undefined && currentSlot < Number(validFrom)) {
    failures.push(
      `not valid yet: starts at slot ${validFrom}, current slot is ${currentSlot}`,
    );
  }
  if (validUntil !== undefined && currentSlot >= Number(validUntil)) {
    const agoHours = ((currentSlot - Number(validUntil)) / 3600).toFixed(1);
    failures.push(
      `expired: valid until slot ${validUntil}, current slot is ${currentSlot} (${agoHours}h past). Rebuild it.`,
    );
  }

  // ---- and it must fit -----------------------------------------------------
  const { maxTxSize } = await provider.getProtocolParameters();
  if (sizeBytes > Number(maxTxSize)) {
    failures.push(
      `too large: ${sizeBytes} bytes exceeds the ${maxTxSize}-byte limit`,
    );
  }

  if (failures.length > 0) {
    console.error("\nNot submitting:");
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log("\nAll checks passed.");

  if (opts.dryRun) {
    console.log("--dry-run: not submitting.");
    return;
  }

  if (!opts.yes) {
    const proceed = await confirm({
      message: `Submit this transaction to ${provider.network}? This cannot be undone.`,
      default: false,
    });
    if (!proceed) {
      console.log("Aborted; nothing submitted.");
      return;
    }
  }

  const submitted = await provider.submitTx(envelope.cborHex);
  console.log(`\nSubmitted. Transaction hash:\n${submitted}`);
  if (provider.network === "mainnet") {
    console.log(`https://cardanoscan.io/transaction/${submitted}`);
  }
})();
