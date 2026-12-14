#!/usr/bin/env node

/**
 * Rebuilds a serialized transaction from its own inputs and outputs, letting
 * buildooor re-derive everything that depends on evaluation: the redeemers'
 * execution units, the fee, the change, and the script data hash.
 *
 * Use this when a transaction is stale in more than its hash — most often
 * because the redeemer budgets were computed against different protocol
 * parameters, which makes the fee wrong too. When *only* the script data hash
 * is stale, `fix-script-data-hash.ts` patches that single field and touches
 * nothing else; this rebuilds the whole thing.
 *
 * What is preserved, taken straight from the original: spend inputs (with
 * their redeemers), reference inputs, collateral inputs, outputs, required
 * signers, the validity interval, mint and withdrawal entries, and metadata.
 *
 * What is recomputed: redeemer execution units, fee, the change output, the
 * script data hash and the auxiliary data hash.
 *
 * Note that the change output cannot be preserved *and* the fee recomputed —
 * the difference has to land somewhere. One output is therefore treated as
 * change and rebuilt; by default that is the last output paying the change
 * address with no datum and no reference script. It is always reported, and
 * `--change-index` overrides the choice.
 *
 * Usage:
 *   bun run buildooor-cli/utils/rebuild-tx.ts [options]
 *
 *   --file <path>          envelope to rebuild (default: tx.unsigned at the
 *                          project root)
 *   --out <path>           write here instead of overwriting the input
 *   --change-index <n>     which output to treat as change
 *   --change-address <a>   change address (default: WALLET_ADDRESS)
 *   --keep-all-outputs     preserve every output and let buildooor append a
 *                          new change output instead of rebuilding one
 *   --dry-run              report what would change without writing
 */

import "../load-env";

import {
  Address,
  CredentialType,
  dataFromCborObj,
  Script,
  Value,
  type AddressStr,
} from "@harmoniclabs/buildooor";
import { fromHex, toHex } from "@harmoniclabs/uint8array-utils";
import { readFile, writeFile } from "fs/promises";

import { StakeAddress } from "../contracts/scripts";
import { resolveFromProjectRoot } from "../paths";
import { BlockfrostProvider } from "../providers/blockfrost";
import { CliContext } from "../tx/context";
import type { TxDraft } from "../tx/draft";
import {
  BODY_KEY,
  bodySet,
  bodyUInt,
  decodeMetadata,
  decodeMint,
  decodeOutputs,
  decodeRedeemers,
  decodeWithdrawals,
  ERedeemerTag,
  findRedeemer,
  inlineScripts,
  metadatumFromCborObj,
  pickChangeOutput,
  requiredSigners,
  scriptSourceFor,
  sortTxOutRefs,
  txOutRefs,
} from "./decode-tx";
import { currentScriptDataHash, parseTx } from "./script-data-hash";

interface IOptions {
  file: string;
  out?: string;
  changeIndex?: number;
  changeAddress?: string;
  keepAllOutputs: boolean;
  dryRun: boolean;
}

function usage(): string {
  return [
    "Rebuild a transaction from its own inputs and outputs, recomputing",
    "redeemer costs, fee, change and the script data hash.",
    "",
    "  --file <path>          envelope to rebuild (default: tx.unsigned at the project root)",
    "  --out <path>           write here instead of overwriting the input",
    "  --change-index <n>     which output to treat as change",
    "  --change-address <a>   change address (default: WALLET_ADDRESS)",
    "  --keep-all-outputs     keep every output; buildooor appends a new change output",
    "  --dry-run              report what would change without writing",
  ].join("\n");
}

function parseArgs(argv: string[]): IOptions {
  const opts: IOptions = {
    file: resolveFromProjectRoot("tx.unsigned"),
    keepAllOutputs: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} needs a value`);
      return value;
    };
    switch (arg) {
      case "--file":
      case "-f":
        opts.file = next();
        break;
      case "--out":
      case "-o":
        opts.out = next();
        break;
      case "--change-index":
        opts.changeIndex = Number(next());
        if (!Number.isInteger(opts.changeIndex) || opts.changeIndex < 0) {
          throw new Error("--change-index must be a non-negative integer");
        }
        break;
      case "--change-address":
        opts.changeAddress = next();
        break;
      case "--keep-all-outputs":
        opts.keepAllOutputs = true;
        break;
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
        throw new Error(`unrecognized argument ${JSON.stringify(arg)}`);
    }
  }

  return opts;
}

const ada = (lovelace: bigint) =>
  `${(Number(lovelace) / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 6 })} ADA`;

void (async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const envelope = JSON.parse(await readFile(opts.file, "utf-8"));
  if (typeof envelope.cborHex !== "string") {
    throw new Error(`${opts.file} has no "cborHex" field`);
  }

  const key = process.env.BLOCKFROST_KEY;
  if (!key) throw new Error("BLOCKFROST_KEY is required to resolve the inputs");

  const parsed = parseTx(fromHex(envelope.cborHex));
  const { body, witnesses } = parsed;

  const provider = new BlockfrostProvider(key);
  const changeAddressStr = opts.changeAddress ?? process.env.WALLET_ADDRESS;
  if (!changeAddressStr) {
    throw new Error(
      "no change address: set WALLET_ADDRESS or pass --change-address",
    );
  }
  const ctx = await CliContext.from(provider, changeAddressStr as AddressStr);
  const changeAddress = Address.fromString(changeAddressStr);

  // ---- resolve everything the original referenced -------------------------
  //
  // Two orders matter, and they differ. Redeemer indices address the *sorted*
  // input set, so that is how a redeemer is matched to its input. But inputs
  // are handed to the builder in the original *serialized* order, so the
  // rebuild reproduces the original bytes when nothing else has changed;
  // buildooor sorts internally when assigning redeemer indices, so this does
  // not disturb them.
  const serializedRefs = txOutRefs(bodySet(body, BODY_KEY.inputs));
  const spendRefs = sortTxOutRefs(serializedRefs);
  const refInputRefs = txOutRefs(bodySet(body, BODY_KEY.referenceInputs));
  const collateralRefs = txOutRefs(bodySet(body, BODY_KEY.collateralInputs));

  const [spendInputs, refInputs, collateral] = await Promise.all([
    provider.resolveUtxos(spendRefs),
    provider.resolveUtxos(refInputRefs),
    provider.resolveUtxos(collateralRefs),
  ]);

  // resolveUtxos may reorder; keep the canonical order the redeemer indices use
  const byRef = new Map(spendInputs.map((u) => [u.utxoRef.toString(), u]));
  const orderedInputs = serializedRefs.map((ref) => {
    const utxo = byRef.get(ref.toString());
    if (!utxo) throw new Error(`could not resolve input ${ref.toString()}`);
    return utxo;
  });

  const redeemers = decodeRedeemers(witnesses);

  // spend redeemer per input, resolved through the sorted order it indexes
  const spendRedeemerByRef = new Map<string, ReturnType<typeof findRedeemer>>();
  spendRefs.forEach((ref, sortedIndex) => {
    const redeemer = findRedeemer(redeemers, ERedeemerTag.Spend, sortedIndex);
    if (redeemer) spendRedeemerByRef.set(ref.toString(), redeemer);
  });
  const inline = inlineScripts(witnesses);
  const outputs = decodeOutputs(body);

  // ---- decide what to do about change ------------------------------------
  const changeIndex = opts.keepAllOutputs
    ? undefined
    : (opts.changeIndex ?? pickChangeOutput(outputs, changeAddress));

  if (opts.changeIndex !== undefined && opts.changeIndex >= outputs.length) {
    throw new Error(
      `--change-index ${opts.changeIndex} is out of range; the transaction has ${outputs.length} outputs`,
    );
  }
  if (!opts.keepAllOutputs && changeIndex === undefined) {
    throw new Error(
      `no output pays ${changeAddress.toString()} without a datum, so the change ` +
        `output could not be identified. Pass --change-index, or ` +
        `--keep-all-outputs to have a new change output appended instead.`,
    );
  }

  // ---- reassemble --------------------------------------------------------
  const draft: TxDraft = ctx
    .newTransaction()
    .setChangeAddress(changeAddress)
    .setCollateral(collateral)
    .referenceUtxos(refInputs)
    .requireSigners(requiredSigners(body));

  orderedInputs.forEach((utxo) => {
    const creds = utxo.resolved.address.paymentCreds;
    if (creds.type !== CredentialType.Script) {
      draft.addInput(utxo);
      return;
    }
    const redeemer = spendRedeemerByRef.get(utxo.utxoRef.toString());
    if (!redeemer) {
      throw new Error(
        `script input ${utxo.utxoRef.toString()} has no spend redeemer ` +
          `(looked it up at index ${spendRefs.findIndex((r) => r.toString() === utxo.utxoRef.toString())} of the sorted input set)`,
      );
    }
    draft.addScriptInput(
      utxo,
      dataFromCborObj(redeemer.data),
      scriptSourceFor(
        creds.hash.toString(),
        refInputs,
        inline,
        `input ${utxo.utxoRef.toString()}`,
      ),
    );
  });

  outputs.forEach((out, index) => {
    if (index === changeIndex) return;
    draft.payTo(out.address, out.value, out.datum as never, out.refScript);
  });

  decodeMint(body).forEach((entry, index) => {
    const redeemer = findRedeemer(redeemers, ERedeemerTag.Mint, index);
    if (!redeemer) {
      throw new Error(`mint of policy ${entry.policy} has no redeemer`);
    }
    const source = scriptSourceFor(
      entry.policy,
      refInputs,
      inline,
      `mint of policy ${entry.policy}`,
    );
    if (!(source instanceof Script)) {
      throw new Error(
        `minting policy ${entry.policy} is only available as a reference script; ` +
          `rebuilding a mint needs the script itself`,
      );
    }
    draft.mint(
      { policy: entry.policy as never, assets: entry.assets },
      source,
      dataFromCborObj(redeemer.data),
    );
  });

  decodeWithdrawals(body).forEach((entry, index) => {
    const redeemer = findRedeemer(redeemers, ERedeemerTag.Withdrawal, index);
    if (!redeemer) {
      throw new Error(
        `withdrawal from reward account ${entry.rewardAccount} has no redeemer; ` +
          `only script-controlled reward accounts can be rebuilt`,
      );
    }
    // network and credential type come from the reward account's header byte;
    // the credential hash is the remaining 28 bytes
    const rewardAccount = StakeAddress.fromBytes(fromHex(entry.rewardAccount));
    draft.withdraw(
      rewardAccount,
      entry.amount,
      dataFromCborObj(redeemer.data),
      scriptSourceFor(
        entry.rewardAccount.slice(2),
        refInputs,
        inline,
        `withdrawal from ${rewardAccount.toString()}`,
      ),
    );
  });

  const validityStart = bodyUInt(body, BODY_KEY.validityStart);
  if (validityStart !== undefined) draft.validFromSlot(Number(validityStart));
  const invalidHereafter = bodyUInt(body, BODY_KEY.invalidHereafter);
  if (invalidHereafter !== undefined) {
    draft.validToSlot(Number(invalidHereafter));
  }

  for (const [label, metadatum] of decodeMetadata(parsed)) {
    draft.setMetadata(label, metadatumFromCborObj(label, metadatum));
  }

  // no extra funding: the rebuild keeps the original input set
  const rebuilt = draft.buildSync([]);

  // ---- report ------------------------------------------------------------
  const oldFee = bodyUInt(body, BODY_KEY.fee) ?? 0n;
  const oldHash = currentScriptDataHash(body);
  const oldChange =
    changeIndex === undefined ? undefined : outputs[changeIndex];
  // buildooor appends its change output last, so that is where to look —
  // searching by address would match a payment back to the same wallet
  const lastOut = rebuilt.body.outputs[rebuilt.body.outputs.length - 1];
  const newChange =
    lastOut?.address.toString() === changeAddress.toString()
      ? lastOut
      : undefined;

  console.log(`file:            ${opts.file}`);
  console.log(
    `inputs:          ${orderedInputs.length} (${refInputs.length} reference, ${collateral.length} collateral)`,
  );
  console.log(
    `outputs:         ${outputs.length}${
      changeIndex === undefined
        ? " (all preserved, change appended)"
        : ` (index ${changeIndex} rebuilt as change)`
    }`,
  );
  console.log(`fee:             ${oldFee} -> ${rebuilt.body.fee}`);
  if (newChange) {
    console.log(
      `change:          ${oldChange ? ada(oldChange.value.lovelaces) : "(none)"} -> ${ada(newChange.value.lovelaces)}`,
    );
  } else {
    console.log(
      "change:          (could not identify the rebuilt change output)",
    );
  }
  console.log(
    `script data hash: ${oldHash ? toHex(oldHash.buffer) : "(absent)"} -> ${rebuilt.body.scriptDataHash?.toString() ?? "(absent)"}`,
  );

  for (const redeemer of rebuilt.witnesses.redeemers ?? []) {
    const before = findRedeemer(
      redeemers,
      Number(redeemer.tag) as ERedeemerTag,
      Number(redeemer.index),
    );
    console.log(
      `redeemer ${ERedeemerTag[Number(redeemer.tag)]}#${redeemer.index}: ` +
        `mem ${before?.memory ?? "?"} -> ${redeemer.execUnits.mem}, ` +
        `cpu ${before?.steps ?? "?"} -> ${redeemer.execUnits.cpu}`,
    );
  }

  // value conservation, independently of what buildooor believes
  const totalIn = orderedInputs.reduce(
    (sum, u) => Value.add(sum, u.resolved.value),
    Value.zero,
  );
  const totalOut = rebuilt.body.outputs.reduce(
    (sum, o) => Value.add(sum, o.value),
    Value.zero,
  );
  const balanced = totalIn.lovelaces === totalOut.lovelaces + rebuilt.body.fee;
  console.log(
    `balanced:        ${balanced} (in ${totalIn.lovelaces}, out ${totalOut.lovelaces}, fee ${rebuilt.body.fee})`,
  );
  if (!balanced) {
    throw new Error(
      "rebuilt transaction does not conserve value; refusing to write",
    );
  }

  const nextCborHex = toHex(rebuilt.toCborBytes());
  if (nextCborHex === envelope.cborHex.toLowerCase()) {
    console.log("\nIdentical to the original; leaving the file untouched.");
    return;
  }

  if (opts.dryRun) {
    console.log("\n--dry-run: not writing.");
    console.log(`rebuilt cbor: ${nextCborHex.slice(0, 80)}...`);
    return;
  }

  const target = opts.out ?? opts.file;
  await writeFile(
    target,
    `${JSON.stringify({ ...envelope, cborHex: nextCborHex }, null, 2)}\n`,
    "utf-8",
  );
  console.log(`\nWrote ${target}.`);
})();
