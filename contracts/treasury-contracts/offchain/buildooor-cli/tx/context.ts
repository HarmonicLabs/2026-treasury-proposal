/**
 * The buildooor equivalent of a `Blaze` instance: provider + tx builder +
 * the (watch-only) wallet the CLI pays fees from.
 *
 * One notable difference from blaze: blaze's `TxBuilder` pulls wallet UTxOs in
 * during `complete()`, while buildooor expects the caller to supply inputs and
 * a change address. `newTransaction()` therefore funds every transaction up
 * front from the configured wallet.
 */

import {
  Address,
  TxBuilder,
  UTxO,
  Value,
  type AddressStr,
  type ProtocolParameters,
} from "@harmoniclabs/buildooor";
import { toHex } from "@harmoniclabs/uint8array-utils";

import type { ICompiledScripts, IConfigs } from "../contracts/scripts";
import { NetworkId } from "../contracts/scripts";
import type { ITreasuryProvider } from "../providers/types";
import { TxDraft } from "./draft";

function cmp(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * A value as `[unit, quantity]` pairs, where the empty unit is lovelace and
 * every other is `policyId + assetNameHex`.
 */
export function valueUnits(value: Value): [string, bigint][] {
  const units: [string, bigint][] = [];
  for (const entry of value.map) {
    const policy = entry.policy.toString();
    for (const asset of entry.assets) {
      units.push([
        policy === "" ? "" : policy + toHex(asset.name),
        asset.quantity,
      ]);
    }
  }
  return units;
}

export function unitQuantity(value: Value, unit: string): bigint {
  return valueUnits(value).find(([u]) => u === unit)?.[1] ?? 0n;
}

/** Asset name of the registry NFT, `"REGISTRY"` as hex. */
export const REGISTRY_ASSET_NAME = toHex(Buffer.from("REGISTRY"));

/**
 * Slack added to the computed shortfall, covering the fee and the collateral.
 *
 * Neither is known before the transaction is built, and collateral is taken
 * from an ordinary input, so the selection has to leave room for both.
 */
const DEFAULT_FUNDING_HEADROOM_LOVELACE = 5_000_000n;

export class CliContext {
  readonly provider: ITreasuryProvider;
  readonly txBuilder: TxBuilder;
  readonly walletAddress: Address;
  readonly network: NetworkId;
  /**
   * The full parameter set. `txBuilder.protocolParamters` is the trimmed
   * builder-specific subset and omits things like `stakeAddressDeposit`.
   */
  readonly protocolParameters: ProtocolParameters;

  private constructor(
    provider: ITreasuryProvider,
    txBuilder: TxBuilder,
    walletAddress: Address,
    protocolParameters: ProtocolParameters,
  ) {
    this.provider = provider;
    this.txBuilder = txBuilder;
    this.walletAddress = walletAddress;
    this.network = provider.networkId;
    this.protocolParameters = protocolParameters;
  }

  static async from(
    provider: ITreasuryProvider,
    walletAddress: Address | AddressStr,
  ): Promise<CliContext> {
    const [params, genesis] = await Promise.all([
      provider.getProtocolParameters(),
      provider.getGenesisInfos(),
    ]);
    return new CliContext(
      provider,
      new TxBuilder(params, genesis),
      typeof walletAddress === "string"
        ? Address.fromString(walletAddress)
        : walletAddress,
      params,
    );
  }

  /** Slack over the computed shortfall, for the fee and the collateral. */
  readonly defaultFundingHeadroom = DEFAULT_FUNDING_HEADROOM_LOVELACE;

  /** Starts a new transaction, with change going back to the wallet. */
  newTransaction(): TxDraft {
    return new TxDraft(this);
  }

  /**
   * Selects wallet UTxOs covering `shortfall` plus `headroom` lovelace.
   *
   * buildooor ships `keepRelevant` for this, but it is unusable as of 0.2.9:
   * given a `Value` it reads `Object.keys` of an array and so loses the
   * requirement entirely (selecting nothing), and given a record its
   * "enough selected" test evaluates `quantity + unit === a.unit`, which parses
   * as `(quantity + unit) === a.unit` and is never true — so it never stops
   * early and drags the whole wallet into the transaction.
   *
   * This selects smallest-first, which keeps small UTxOs consolidated and
   * avoids pulling a treasury-sized UTxO in to pay a fee of a few ada.
   * Ada-only UTxOs are preferred because collateral is taken from an ordinary
   * input and a token-bearing one forces a collateral return.
   */
  async selectFunding(
    shortfall: Value,
    headroom: bigint = DEFAULT_FUNDING_HEADROOM_LOVELACE,
  ): Promise<UTxO[]> {
    const utxos = await this.provider.getUnspentOutputs(this.walletAddress);
    if (utxos.length === 0) {
      throw new Error(
        `No UTxOs at ${this.walletAddress.toString()}; nothing to pay fees with.`,
      );
    }

    // what the wallet still has to supply, per unit
    const needed = new Map<string, bigint>();
    for (const [unit, quantity] of valueUnits(shortfall)) {
      if (quantity > 0n) needed.set(unit, quantity);
    }
    needed.set("", (needed.get("") ?? 0n) + headroom);

    const remaining = [...utxos];
    const selected: UTxO[] = [];

    const take = (utxo: UTxO) => {
      remaining.splice(remaining.indexOf(utxo), 1);
      selected.push(utxo);
      for (const [unit, quantity] of valueUnits(utxo.resolved.value)) {
        const outstanding = needed.get(unit);
        if (outstanding === undefined) continue;
        if (outstanding <= quantity) needed.delete(unit);
        else needed.set(unit, outstanding - quantity);
      }
    };

    // native tokens first: far fewer UTxOs can supply them
    for (const unit of [...needed.keys()].filter((u) => u !== "")) {
      while (needed.has(unit)) {
        const candidates = remaining
          .filter((u) => unitQuantity(u.resolved.value, unit) > 0n)
          .sort(
            (a, b) =>
              cmp(
                unitQuantity(a.resolved.value, unit),
                unitQuantity(b.resolved.value, unit),
              ) || cmp(a.resolved.value.lovelaces, b.resolved.value.lovelaces),
          );
        if (candidates.length === 0) {
          throw new Error(
            `Wallet at ${this.walletAddress.toString()} is short of ${needed.get(unit)} of asset ${unit}`,
          );
        }
        take(candidates[candidates.length - 1]);
      }
    }

    // then lovelace: ada-only UTxOs first, smallest first within each group
    const byPreference = (a: UTxO, b: UTxO) =>
      cmp(
        Value.isAdaOnly(a.resolved.value) ? 0n : 1n,
        Value.isAdaOnly(b.resolved.value) ? 0n : 1n,
      ) || cmp(a.resolved.value.lovelaces, b.resolved.value.lovelaces);

    while (needed.has("")) {
      const candidates = remaining.sort(byPreference);
      if (candidates.length === 0) {
        const held = utxos.reduce(
          (sum, u) => sum + u.resolved.value.lovelaces,
          0n,
        );
        throw new Error(
          `Wallet at ${this.walletAddress.toString()} holds ${held} lovelace, ` +
            `${needed.get("")} short of what this transaction needs ` +
            `(including ${headroom} lovelace of headroom for fee and collateral).`,
        );
      }
      // the smallest UTxO that closes the gap on its own, else the largest
      const outstanding = needed.get("")!;
      take(
        candidates.find((u) => u.resolved.value.lovelaces >= outstanding) ??
          candidates[candidates.length - 1],
      );
    }

    return selected;
  }

  /** The UTxO holding the instance's registry NFT. */
  async registryInput(configs: IConfigs): Promise<UTxO> {
    return this.provider.getUnspentOutputByNFT(
      configs.treasury.registry_token + REGISTRY_ASSET_NAME,
    );
  }

  /**
   * Resolves the published reference script for a compiled script, caching it
   * back onto the bundle the way the blaze builders do.
   */
  async scriptRef(
    compiled: ICompiledScripts["treasuryScript" | "vendorScript"],
  ): Promise<UTxO | undefined> {
    if (compiled.scriptRef) return compiled.scriptRef;
    compiled.scriptRef = await this.provider.resolveScriptRef(
      compiled.script.hash.toString(),
    );
    return compiled.scriptRef;
  }

  /**
   * Caps a validity upper bound to the node's foreseeable era horizon — a
   * bound years out makes phase-2 evaluation fail with `PastHorizon`.
   */
  horizonCappedSlot(
    unixUpperBound: number,
    fromUnix: number = Date.now(),
  ): number {
    const maxHorizonHours = this.network === NetworkId.Testnet ? 6 : 36;
    const capped = Math.min(
      unixUpperBound,
      fromUnix + maxHorizonHours * 60 * 60 * 1000,
    );
    return this.provider.unixToSlot(capped) - 30;
  }
}
