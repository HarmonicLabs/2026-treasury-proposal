/**
 * End-to-end build checks: constructs real transactions against live mainnet
 * state and lets buildooor evaluate the scripts locally. Nothing is ever
 * submitted — a transaction that balances, fits the budget and passes phase-2
 * is the strongest signal short of spending real funds.
 *
 * Skipped unless BLOCKFROST_KEY and WALLET_ADDRESS are set.
 *
 * Run with: bun test ./buildooor-cli/tests/build-live.test.ts
 */

import "../load-env";

import { describe, expect, test } from "bun:test";
import { Address, Tx, Value } from "@harmoniclabs/buildooor";
import { Cbor, CborMap, CborTag, CborUInt } from "@harmoniclabs/cbor";
import { blake2b_256 } from "@harmoniclabs/crypto";
import { toHex } from "@harmoniclabs/uint8array-utils";

import metadataJson from "../../metadata.json";
import { ETransactionEvent } from "../../src/metadata/types/events";
import { loadScripts, NetworkId } from "../contracts/scripts";
import { getActualPermission } from "../metadata/permission";
import { METADATA_CONTEXT } from "../metadata/tx-metadata";
import { BlockfrostProvider } from "../providers/blockfrost";
import { CliContext } from "../tx/context";
import { disburse, fund } from "../tx/treasury";
import { readDisburseConfig } from "../config/disburse-config";

const key = process.env.BLOCKFROST_KEY;
const wallet = process.env.WALLET_ADDRESS;
const run = key && wallet ? describe : describe.skip;

const instance = Object.values(metadataJson as any).find(
  (i: any) => i.scripts && i.metadata,
) as any;

/**
 * Flattens a permission tree into every key hash it mentions. The tx only
 * declares required signers, so over-declaring is harmless here and keeps the
 * test free of prompts.
 */
function allKeyHashes(permission: any): string[] {
  if (!permission) return [];
  if ("signature" in permission) return [permission.signature.keyHash];
  if ("allOf" in permission)
    return permission.allOf.scripts.flatMap(allKeyHashes);
  if ("anyOf" in permission)
    return permission.anyOf.scripts.flatMap(allKeyHashes);
  if ("atLeast" in permission)
    return permission.atLeast.scripts.flatMap(allKeyHashes);
  return [];
}

run("building against live state", () => {
  const network = instance.scripts.treasuryScript.network as NetworkId;
  const configs = {
    treasury: instance.scripts.treasuryScript.config,
    vendor: instance.scripts.vendorScript.config,
  };

  async function context(): Promise<CliContext> {
    return CliContext.from(new BlockfrostProvider(key!), wallet! as any);
  }

  async function treasuryUtxo(ctx: CliContext) {
    const scripts = loadScripts(network, configs.treasury, configs.vendor);
    const utxos = await ctx.provider.getUnspentOutputs(
      scripts.treasuryScript.scriptAddress,
    );
    expect(utxos.length).toBeGreaterThan(0);
    return { scripts, utxo: utxos[0] };
  }

  function assertWellFormed(tx: Tx) {
    // a built Tx has already been balanced, fee'd and phase-2 evaluated
    expect(tx.body.inputs.length).toBeGreaterThan(0);
    expect(tx.body.outputs.length).toBeGreaterThan(0);
    expect(tx.body.fee).toBeGreaterThan(0n);
    expect(tx.witnesses.redeemers?.length ?? 0).toBeGreaterThan(0);
    for (const redeemer of tx.witnesses.redeemers ?? []) {
      expect(redeemer.execUnits.mem).toBeGreaterThan(0n);
      expect(redeemer.execUnits.cpu).toBeGreaterThan(0n);
    }
    expect(tx.toCborBytes().length).toBeLessThan(16384);
  }

  /**
   * Checks the auxiliary data by hand rather than via `Tx.fromCbor`.
   *
   * `AuxiliaryData.fromCborObj` in cardano-ledger-ts requires all four
   * optional script arrays to be present, while `toCborObj` omits empty ones,
   * so metadata-only auxiliary data cannot survive its own round-trip. The
   * bytes themselves are correct per the Conway CDDL — tag 259 over a map
   * whose only key is 0 — which is what is asserted here, together with the
   * body's `auxiliary_data_hash`.
   */
  function assertAuxiliaryData(tx: Tx) {
    expect(tx.auxiliaryData).toBeDefined();
    const bytes = tx.auxiliaryData!.toCborBytes();

    const parsed = Cbor.parse(bytes);
    expect(parsed instanceof CborTag).toBe(true);
    expect(Number((parsed as CborTag).tag)).toBe(259);

    const inner = (parsed as CborTag).data;
    expect(inner instanceof CborMap).toBe(true);
    expect(
      (inner as CborMap).map.map((e) => Number((e.k as CborUInt).num)),
    ).toEqual([0]);

    expect(tx.body.auxDataHash?.toString()).toBe(
      toHex(new Uint8Array(blake2b_256(bytes))),
    );
  }

  test("disburse builds, balances and passes phase-2 evaluation", async () => {
    const ctx = await context();
    const { scripts, utxo } = await treasuryUtxo(ctx);

    const signers = allKeyHashes(
      getActualPermission(
        instance.metadata.body.permissions.disburse,
        instance.metadata.body.permissions,
      ),
    );
    expect(signers.length).toBeGreaterThan(0);

    const tx = await disburse({
      ctx,
      configs,
      scripts,
      input: utxo,
      recipient: Address.fromString(wallet! as any),
      amount: Value.lovelaces(1_000_000_000n),
      signers,
    });

    assertWellFormed(tx);
    // the disbursed output plus the treasury remainder must both be present
    const paidToWallet = tx.body.outputs.filter(
      (o) => o.address.toString() === wallet,
    );
    expect(paidToWallet.length).toBeGreaterThan(0);
    const backToScript = tx.body.outputs.filter(
      (o) =>
        o.address.toString() ===
        scripts.treasuryScript.scriptAddress.toString(),
    );
    expect(backToScript.length).toBe(1);
    expect(backToScript[0].value.lovelaces).toBe(
      utxo.resolved.value.lovelaces - 1_000_000_000n,
    );
  }, 120_000);

  test("a disburse-config.json drives a real build end to end", async () => {
    const ctx = await context();
    const { scripts, utxo } = await treasuryUtxo(ctx);

    const signers = allKeyHashes(
      getActualPermission(
        instance.metadata.body.permissions.disburse,
        instance.metadata.body.permissions,
      ),
    );

    const fs = await import("fs/promises");
    const configPath = `${import.meta.dir}/.tmp-disburse-config.json`;
    await fs.writeFile(
      configPath,
      JSON.stringify({
        instance: configs.treasury.registry_token,
        input: `${utxo.utxoRef.id.toString()}#${utxo.utxoRef.index}`,
        recipient: wallet,
        amountLovelace: "1000000000",
        signers,
      }),
    );

    try {
      const config = await readDisburseConfig(
        configPath,
        { required: true },
        ctx.network,
      );
      expect(config).toBeDefined();
      expect(config!.signers).toEqual(signers);
      expect(config!.input).toEqual({
        txId: utxo.utxoRef.id.toString(),
        index: utxo.utxoRef.index,
      });

      const tx = await disburse({
        ctx,
        configs,
        scripts,
        input: utxo,
        recipient: config!.recipient,
        amount: config!.amount,
        signers: config!.signers!,
        after: config!.after,
      });

      assertWellFormed(tx);
      const paid = tx.body.outputs.find((o) => o.address.toString() === wallet);
      expect(paid?.value.lovelaces).toBe(1_000_000_000n);
    } finally {
      await fs.rm(configPath, { force: true });
    }
  }, 120_000);

  test("fund builds, balances and passes phase-2 evaluation", async () => {
    const ctx = await context();
    const { scripts, utxo } = await treasuryUtxo(ctx);

    const signers = allKeyHashes(
      getActualPermission(
        instance.metadata.body.permissions.fund,
        instance.metadata.body.permissions,
      ),
    );

    const vendorKey = signers[0];
    const inSixMonths = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000);

    const tx = await fund({
      ctx,
      configs,
      scripts,
      input: utxo,
      vendor: { Signature: { key_hash: vendorKey } },
      schedule: [{ date: inSixMonths, amount: Value.lovelaces(500_000_000n) }],
      signers,
      metadata: {
        "@context": METADATA_CONTEXT,
        hashAlgorithm: "blake2b-256",
        instance: configs.treasury.registry_token,
        txAuthor: signers[0],
        body: {
          event: ETransactionEvent.FUND,
          identifier: "test-project",
          otherIdentifiers: [],
          label: "Test project",
          description: "built by the buildooor-cli integration test",
          vendor: { label: "Test vendor" },
          milestones: [{ identifier: "m1", label: "First milestone" }],
        },
      } as any,
    });

    assertWellFormed(tx);
    const toVendor = tx.body.outputs.filter(
      (o) =>
        o.address.toString() === scripts.vendorScript.scriptAddress.toString(),
    );
    expect(toVendor.length).toBe(1);
    expect(toVendor[0].value.lovelaces).toBe(500_000_000n);
    assertAuxiliaryData(tx);
  }, 120_000);
});
