/**
 * Checks the buildooor script layer against the blaze one: same parameter
 * application, same script hashes, same addresses — including for the live
 * instance recorded in metadata.json.
 *
 * Run with: bun test ./buildooor-cli/tests/script-parity.test.ts
 */

import { describe, expect, test } from "bun:test";
import { getBurnAddress as blazeBurnAddress } from "@blaze-cardano/core";
import {
  OneshotOneshotMint,
  TreasuryTreasurySpend,
  TreasuryTreasuryWithdraw,
  VendorVendorSpend,
} from "../../src/generated-types/contracts";
import { loadTreasuryScript as blazeLoadTreasuryScript } from "../../src/shared";

import metadataJson from "../../metadata.json";
import {
  constructScriptsFromBytes,
  getBurnAddress,
  loadScripts,
  NetworkId,
  oneshotMintScript,
  treasuryScript,
  vendorScript,
} from "../contracts/scripts";

const instances = Object.entries(metadataJson as any).filter(
  ([, i]: any) => i.scripts,
) as [string, any][];

describe("burn address", () => {
  test("mainnet", () => {
    expect(getBurnAddress(NetworkId.Mainnet).toString()).toBe(
      blazeBurnAddress(1).toBech32(),
    );
  });
  test("testnet", () => {
    expect(getBurnAddress(NetworkId.Testnet).toString()).toBe(
      blazeBurnAddress(0).toBech32(),
    );
  });
});

describe("oneshot minting policy", () => {
  const seeds = [
    { transaction_id: "a".repeat(64), output_index: 0n },
    { transaction_id: `${"0".repeat(63)}f`, output_index: 7n },
    { transaction_id: "deadbeef".repeat(8), output_index: 255n },
  ];

  for (const [idx, seed] of seeds.entries()) {
    test(`seed #${idx}`, () => {
      expect(oneshotMintScript(seed).hash.toString()).toBe(
        new OneshotOneshotMint(seed).Script.hash(),
      );
    });
  }
});

describe("live instance", () => {
  test("at least one instance on disk", () => {
    expect(instances.length).toBeGreaterThan(0);
  });

  for (const [key, instance] of instances) {
    const treasuryConfig = instance.scripts.treasuryScript.config;
    const vendorConfig = instance.scripts.vendorScript.config;
    const network: NetworkId = instance.scripts.treasuryScript.network;

    describe(key, () => {
      test("treasury hash matches blaze", () => {
        expect(treasuryScript(treasuryConfig).hash.toString()).toBe(
          new TreasuryTreasurySpend(treasuryConfig).Script.hash(),
        );
      });

      test("treasury spend and withdraw are the same script", () => {
        expect(new TreasuryTreasuryWithdraw(treasuryConfig).Script.hash()).toBe(
          new TreasuryTreasurySpend(treasuryConfig).Script.hash(),
        );
      });

      test("vendor hash matches blaze", () => {
        expect(vendorScript(vendorConfig).hash.toString()).toBe(
          new VendorVendorSpend(vendorConfig).Script.hash(),
        );
      });

      test("re-applied params reproduce the on-disk script bytes", () => {
        const fromBytes = constructScriptsFromBytes(
          network,
          treasuryConfig,
          instance.scripts.treasuryScript.script,
          vendorConfig,
          instance.scripts.vendorScript.script,
        );
        const fromConfig = loadScripts(network, treasuryConfig, vendorConfig);

        expect(fromBytes.treasuryScript.script.hash.toString()).toBe(
          fromConfig.treasuryScript.script.hash.toString(),
        );
        expect(fromBytes.vendorScript.script.hash.toString()).toBe(
          fromConfig.vendorScript.script.hash.toString(),
        );
      });

      test("script address and reward account match blaze", () => {
        const blaze = blazeLoadTreasuryScript(network, treasuryConfig);
        const ours = loadScripts(
          network,
          treasuryConfig,
          vendorConfig,
        ).treasuryScript;

        expect(ours.scriptAddress.toString()).toBe(
          blaze.scriptAddress.toBech32(),
        );
        expect(ours.rewardAccount.toString()).toBe(
          blaze.rewardAccount!.toString(),
        );
      });
    });
  }
});
