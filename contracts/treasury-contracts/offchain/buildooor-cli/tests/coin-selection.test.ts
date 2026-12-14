/**
 * Wallet UTxO selection: it must cover what the transaction actually needs,
 * and no more — the wallet holds treasury-sized UTxOs alongside dust, and
 * dragging a 200k ADA UTxO in to pay a 0.4 ADA fee is exactly what the old
 * fixed-target heuristic did.
 *
 * Run with: bun test ./buildooor-cli/tests/coin-selection.test.ts
 */

import { describe, expect, test } from "bun:test";
import {
  Address,
  Credential,
  TxOut,
  TxOutRef,
  UTxO,
  Value,
  type AddressStr,
} from "@harmoniclabs/buildooor";

import { NetworkId } from "../contracts/scripts";
import type { ITreasuryProvider } from "../providers/types";
import { CliContext } from "../tx/context";

const KEY = "7f0e0f6fb80bbfada6e78876ebdf151b87d93630fd844cebd4e641de";
const POLICY = "ad29afeb1b359ee5088d94c4d6d50c4b81b687493c4d603594dca51e";
const WALLET = new Address({
  network: "mainnet",
  paymentCreds: Credential.keyHash(KEY),
  type: "enterprise",
});

function utxo(index: number, value: Value): UTxO {
  return new UTxO({
    utxoRef: new TxOutRef({
      id: index.toString(16).padStart(64, "0"),
      index: 0,
    }),
    resolved: new TxOut({ address: WALLET, value }),
  });
}

const ada = (n: bigint) => Value.lovelaces(n);
const withToken = (lovelace: bigint, qty: bigint) =>
  Value.add(
    ada(lovelace),
    Value.singleAsset(POLICY, Buffer.from("5445535431", "hex"), qty),
  );

/** A wallet shaped like the real one: lots of dust plus two huge UTxOs. */
const WALLET_UTXOS = [
  utxo(1, ada(2_000_000n)),
  utxo(2, ada(5_000_000n)),
  utxo(3, ada(46_057_884n)),
  utxo(4, ada(151_174_663n)),
  utxo(5, withToken(1_500_000n, 100n)),
  utxo(6, ada(210_000_000_000n)),
  utxo(7, ada(113_222_059_081n)),
];

function contextWith(utxos: UTxO[]): Promise<CliContext> {
  const provider = {
    networkId: NetworkId.Mainnet,
    getUnspentOutputs: async (_a: Address | AddressStr) => utxos,
    getGenesisInfos: async () => ({
      systemStartPosixMs: 1596059091000,
      slotLengthMs: 1000,
      startSlotNo: 4492800,
    }),
    getProtocolParameters: async () =>
      (await import("@harmoniclabs/buildooor")).defaultProtocolParameters,
  } as unknown as ITreasuryProvider;

  return CliContext.from(provider, WALLET);
}

const totalLovelace = (utxos: UTxO[]) =>
  utxos.reduce((sum, u) => sum + u.resolved.value.lovelaces, 0n);

describe("selectFunding", () => {
  test("a fee-only requirement takes the smallest sufficient UTxO", async () => {
    const ctx = await contextWith(WALLET_UTXOS);
    const selected = await ctx.selectFunding(Value.zero, 5_000_000n);

    expect(selected.length).toBe(1);
    expect(selected[0].resolved.value.lovelaces).toBe(5_000_000n);
  });

  test("never reaches for a treasury-sized UTxO when dust suffices", async () => {
    const ctx = await contextWith(WALLET_UTXOS);
    const selected = await ctx.selectFunding(ada(40_000_000n), 5_000_000n);

    expect(totalLovelace(selected)).toBeGreaterThanOrEqual(45_000_000n);
    for (const u of selected) {
      expect(u.resolved.value.lovelaces).toBeLessThan(1_000_000_000n);
    }
  });

  test("prefers ada-only UTxOs, so collateral needs no return", async () => {
    const ctx = await contextWith(WALLET_UTXOS);
    const selected = await ctx.selectFunding(Value.zero, 5_000_000n);

    for (const u of selected) {
      expect(Value.isAdaOnly(u.resolved.value)).toBe(true);
    }
  });

  test("accumulates several UTxOs when no single one covers the gap", async () => {
    const ctx = await contextWith([
      utxo(1, ada(2_000_000n)),
      utxo(2, ada(3_000_000n)),
      utxo(3, ada(4_000_000n)),
    ]);
    const selected = await ctx.selectFunding(Value.zero, 8_000_000n);

    expect(selected.length).toBeGreaterThan(1);
    expect(totalLovelace(selected)).toBeGreaterThanOrEqual(8_000_000n);
  });

  test("pulls in a token-bearing UTxO when a token is required", async () => {
    const ctx = await contextWith(WALLET_UTXOS);
    const selected = await ctx.selectFunding(
      Value.singleAsset(POLICY, Buffer.from("5445535431", "hex"), 50n),
      5_000_000n,
    );

    const tokenUtxos = selected.filter(
      (u) => !Value.isAdaOnly(u.resolved.value),
    );
    expect(tokenUtxos.length).toBe(1);
    expect(totalLovelace(selected)).toBeGreaterThanOrEqual(5_000_000n);
  });

  test("ignores a negative shortfall (inputs already exceed outputs)", async () => {
    const ctx = await contextWith(WALLET_UTXOS);
    // the script inputs already cover the outputs, so only headroom is needed
    const selected = await ctx.selectFunding(ada(-500_000_000n), 5_000_000n);

    expect(selected.length).toBe(1);
    expect(selected[0].resolved.value.lovelaces).toBe(5_000_000n);
  });

  test("reports a shortfall rather than building something unpayable", async () => {
    const ctx = await contextWith([utxo(1, ada(1_000_000n))]);
    await expect(ctx.selectFunding(Value.zero, 5_000_000n)).rejects.toThrow(
      /holds 1000000 lovelace.*short of/s,
    );
  });

  test("reports an empty wallet clearly", async () => {
    const ctx = await contextWith([]);
    await expect(ctx.selectFunding(Value.zero)).rejects.toThrow(
      /No UTxOs at .*nothing to pay fees with/s,
    );
  });
});
