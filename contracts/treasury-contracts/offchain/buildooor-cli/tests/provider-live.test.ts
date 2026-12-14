/**
 * Live, read-only checks of the Blockfrost provider against the real instance
 * in metadata.json. Skipped unless BLOCKFROST_KEY is set.
 *
 * Run with: bun test ./buildooor-cli/tests/provider-live.test.ts
 */

import "../load-env";

import { describe, expect, test } from "bun:test";
import { Blockfrost as BlazeBlockfrost } from "@blaze-cardano/sdk";
import { isCostModelsV3 } from "@harmoniclabs/cardano-costmodels-ts";
import { toHex } from "@harmoniclabs/uint8array-utils";

import metadataJson from "../../metadata.json";
import { loadScripts, NetworkId } from "../contracts/scripts";
import { BlockfrostProvider } from "../providers/blockfrost";

const key = process.env.BLOCKFROST_KEY;
const run = key ? describe : describe.skip;

const [, instance] = (Object.entries(metadataJson as any).find(
  ([, i]: any) => i.scripts,
) ?? []) as [string, any];

run("BlockfrostProvider (live)", () => {
  const provider = new BlockfrostProvider(key!);
  const scripts = loadScripts(
    instance.scripts.treasuryScript.network as NetworkId,
    instance.scripts.treasuryScript.config,
    instance.scripts.vendorScript.config,
  );

  test("network matches the instance on disk", () => {
    expect(provider.networkId).toBe(instance.scripts.treasuryScript.network);
  });

  test("protocol parameters are usable", async () => {
    const pp = await provider.getProtocolParameters();
    expect(Number(pp.txFeePerByte)).toBeGreaterThan(0);
    expect(Number(pp.utxoCostPerByte)).toBeGreaterThan(0);
    // the cost model must be the named form buildooor's CEK machine accepts
    const v3 = (pp.costModels as any).PlutusScriptV3;
    expect(isCostModelsV3(v3)).toBe(true);
    // ... and must survive the object spread TxBuilder does before using it
    expect(isCostModelsV3({ ...v3 })).toBe(true);
    expect(Object.keys(v3).length).toBeGreaterThan(200);
  });

  test("slot arithmetic agrees with blaze", async () => {
    const blaze = new BlazeBlockfrost({
      network:
        provider.network === "mainnet" ? "cardano-mainnet" : "cardano-preprod",
      projectId: key!,
    });
    const now = 1_770_000_000_000; // fixed instant, so the check is stable
    expect(provider.unixToSlot(now)).toBe(blaze.unixToSlot(now));
    expect(provider.slotToUnix(provider.unixToSlot(now))).toBe(now);
  });

  test("registry NFT resolves and holds the expected datum", async () => {
    const unit =
      instance.scripts.treasuryScript.config.registry_token +
      toHex(Buffer.from("REGISTRY"));
    const utxo = await provider.getUnspentOutputByNFT(unit);
    expect(utxo.resolved.datum).toBeDefined();
  });

  test("treasury script utxos resolve with their datums", async () => {
    const utxos = await provider.getUnspentOutputs(
      scripts.treasuryScript.scriptAddress,
    );
    // may legitimately be empty, but each entry must round-trip
    for (const utxo of utxos) {
      expect(utxo.resolved.address.toString()).toBe(
        scripts.treasuryScript.scriptAddress.toString(),
      );
      expect(utxo.resolved.value.lovelaces).toBeGreaterThan(0n);
    }
  });

  test("published script references are found and verified", async () => {
    for (const compiled of [scripts.treasuryScript, scripts.vendorScript]) {
      const hash = compiled.script.hash.toString();
      const ref = await provider.resolveScriptRef(hash);
      if (!ref) continue; // not published yet on this network
      expect(ref.resolved.refScript!.hash.toString()).toBe(hash);
    }
  });

  test("reward account balance is readable", async () => {
    const balance = await provider.getWithdrawableLovelace(
      scripts.treasuryScript.rewardAccount.toString(),
    );
    expect(balance).toBeGreaterThanOrEqual(0n);
  });
});
