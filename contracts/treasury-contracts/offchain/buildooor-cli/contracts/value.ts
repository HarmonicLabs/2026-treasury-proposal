/**
 * Conversions between a ledger `Value` and the aiken dict-of-dicts the
 * contracts use — the buildooor counterpart of `coreValueToContractsValue` /
 * `contractsValueToCoreValue` in `src/shared`.
 */

import {
  Address,
  CredentialType,
  Value,
  type IValue,
} from "@harmoniclabs/buildooor";
import { toHex } from "@harmoniclabs/uint8array-utils";

import type {
  TContractsCredential,
  IContractsAddress,
  IContractsValue,
} from "./data";

export function coreValueToContractsValue(value: Value): IContractsValue {
  const out: IContractsValue = {};
  for (const entry of value.map) {
    const policy = entry.policy.toString();
    for (const asset of entry.assets) {
      if (asset.quantity === 0n) continue;
      out[policy] ??= {};
      out[policy][toHex(asset.name)] = asset.quantity;
    }
  }
  return out;
}

export function contractsValueToCoreValue(amount: IContractsValue): Value {
  const entries: IValue = [];
  for (const [policy, assets] of Object.entries(amount)) {
    const nonZero = Object.entries(assets).filter(([, qty]) => qty !== 0n);
    if (nonZero.length === 0) continue;
    entries.push({
      policy: policy as never,
      assets: nonZero.map(([name, quantity]) => ({ name, quantity })),
    } as never);
  }
  if (entries.length === 0) return Value.zero;
  return new Value(entries);
}

/** `true` when the value carries no ada and no assets. */
export function isEmptyValue(value: Value): boolean {
  return Value.isZero(value);
}

/**
 * Converts a ledger address into the aiken `Address` the allowlist validator
 * is parameterised with — the counterpart of `coreAddressToContractsAddress`.
 */
export function addressToContractsAddress(address: Address): IContractsAddress {
  const toCred = (type: CredentialType, hash: string): TContractsCredential =>
    type === CredentialType.KeyHash
      ? { VerificationKey: [hash] }
      : { Script: [hash] };

  const out: IContractsAddress = {
    payment_credential: toCred(
      address.paymentCreds.type,
      address.paymentCreds.hash.toString(),
    ),
  };

  const stake = address.stakeCreds;
  if (stake && stake.type !== "pointer") {
    out.stake_credential = {
      Inline: [
        toCred(
          stake.type === "script"
            ? CredentialType.Script
            : CredentialType.KeyHash,
          stake.hash.toString(),
        ),
      ],
    };
  }

  return out;
}
