/**
 * Plutus data codecs for the treasury/vendor contracts, written against
 * `@harmoniclabs/plutus-data` instead of `@blaze-cardano/data`.
 *
 * The blaze CLI gets these for free from the generated blueprint types
 * (`src/generated-types/contracts.ts`); there is no buildooor blueprint
 * codegen, so the handful of types the CLI actually touches are hand-written
 * here. They are byte-for-byte compatible with the blaze schemas — see
 * `buildooor-cli/tests/data-parity.test.ts`.
 */

import {
  Data,
  DataB,
  DataConstr,
  DataI,
  DataList,
  DataMap,
  DataPair,
} from "@harmoniclabs/buildooor";
import { fromHex, toHex } from "@harmoniclabs/uint8array-utils";

// -------------------------------------------------------------------------
// primitives
// -------------------------------------------------------------------------

export function bytes(hex: string): DataB {
  return new DataB(fromHex(hex));
}

export function unBytes(data: Data): string {
  if (!(data instanceof DataB)) throw new Error("expected a bytestring");
  return toHex(data.bytes);
}

export function unInt(data: Data): bigint {
  if (!(data instanceof DataI)) throw new Error("expected an integer");
  return data.int;
}

export function unConstr(data: Data, name: string): DataConstr {
  if (!(data instanceof DataConstr))
    throw new Error(`expected a constructor for ${name}`);
  return data;
}

export function unList(data: Data, name: string): Data[] {
  if (!(data instanceof DataList))
    throw new Error(`expected a list for ${name}`);
  return data.list;
}

// -------------------------------------------------------------------------
// aiken/cardano value: Dict<PolicyId, Dict<AssetName, Int>>
// -------------------------------------------------------------------------

export interface IContractsValue {
  [policyId: string]: { [assetName: string]: bigint };
}

/**
 * Aiken dictionaries are association lists sorted by key bytes; the ledger
 * hands the validator a canonically ordered value, so anything we build has to
 * be sorted the same way or the on-chain equality check fails.
 */
function sortedEntries<T>(record: { [k: string]: T }): [string, T][] {
  return Object.entries(record).sort(([a], [b]) => {
    const l = fromHex(a);
    const r = fromHex(b);
    const len = Math.min(l.length, r.length);
    for (let i = 0; i < len; i++) {
      if (l[i] !== r[i]) return l[i] - r[i];
    }
    return l.length - r.length;
  });
}

export function contractsValueToData(value: IContractsValue): Data {
  return new DataMap(
    sortedEntries(value).map(
      ([policy, assets]) =>
        new DataPair(
          bytes(policy),
          new DataMap(
            sortedEntries(assets).map(
              ([name, amount]) => new DataPair(bytes(name), new DataI(amount)),
            ),
          ),
        ),
    ),
  );
}

export function contractsValueFromData(data: Data): IContractsValue {
  if (!(data instanceof DataMap)) throw new Error("expected a value map");
  const out: IContractsValue = {};
  for (const entry of data.map) {
    const policy = unBytes(entry.fst);
    const assets: { [assetName: string]: bigint } = {};
    if (!(entry.snd instanceof DataMap))
      throw new Error("expected an asset map");
    for (const asset of entry.snd.map) {
      assets[unBytes(asset.fst)] = unInt(asset.snd);
    }
    out[policy] = assets;
  }
  return out;
}

// -------------------------------------------------------------------------
// TMultisigScript
// -------------------------------------------------------------------------

export type TMultisigScript =
  | { Signature: { key_hash: string } }
  | { AllOf: { scripts: TMultisigScript[] } }
  | { AnyOf: { scripts: TMultisigScript[] } }
  | { AtLeast: { required: bigint; scripts: TMultisigScript[] } }
  | { Before: { time: bigint } }
  | { After: { time: bigint } }
  | { Script: { script_hash: string } };

export function multisigToData(msig: TMultisigScript): Data {
  if ("Signature" in msig)
    return new DataConstr(0, [bytes(msig.Signature.key_hash)]);
  if ("AllOf" in msig)
    return new DataConstr(1, [
      new DataList(msig.AllOf.scripts.map(multisigToData)),
    ]);
  if ("AnyOf" in msig)
    return new DataConstr(2, [
      new DataList(msig.AnyOf.scripts.map(multisigToData)),
    ]);
  if ("AtLeast" in msig)
    return new DataConstr(3, [
      new DataI(msig.AtLeast.required),
      new DataList(msig.AtLeast.scripts.map(multisigToData)),
    ]);
  if ("Before" in msig) return new DataConstr(4, [new DataI(msig.Before.time)]);
  if ("After" in msig) return new DataConstr(5, [new DataI(msig.After.time)]);
  if ("Script" in msig)
    return new DataConstr(6, [bytes(msig.Script.script_hash)]);
  throw new Error(`unrecognized TMultisigScript: ${JSON.stringify(msig)}`);
}

export function multisigFromData(data: Data): TMultisigScript {
  const c = unConstr(data, "TMultisigScript");
  switch (Number(c.constr)) {
    case 0:
      return { Signature: { key_hash: unBytes(c.fields[0]) } };
    case 1:
      return {
        AllOf: {
          scripts: unList(c.fields[0], "AllOf").map(multisigFromData),
        },
      };
    case 2:
      return {
        AnyOf: {
          scripts: unList(c.fields[0], "AnyOf").map(multisigFromData),
        },
      };
    case 3:
      return {
        AtLeast: {
          required: unInt(c.fields[0]),
          scripts: unList(c.fields[1], "AtLeast").map(multisigFromData),
        },
      };
    case 4:
      return { Before: { time: unInt(c.fields[0]) } };
    case 5:
      return { After: { time: unInt(c.fields[0]) } };
    case 6:
      return { Script: { script_hash: unBytes(c.fields[0]) } };
    default:
      throw new Error(`unrecognized TMultisigScript constructor ${c.constr}`);
  }
}

// -------------------------------------------------------------------------
// Payout / VendorDatum
// -------------------------------------------------------------------------

export type TPayoutStatus = "Active" | "Paused";

export interface IPayout {
  maturation: bigint;
  value: IContractsValue;
  status: TPayoutStatus;
}

export interface IVendorDatum {
  vendor: TMultisigScript;
  payouts: IPayout[];
}

export function payoutStatusToData(status: TPayoutStatus): Data {
  return new DataConstr(status === "Active" ? 0 : 1, []);
}

export function payoutStatusFromData(data: Data): TPayoutStatus {
  const c = unConstr(data, "TPayoutStatus");
  return Number(c.constr) === 0 ? "Active" : "Paused";
}

export function payoutToData(payout: IPayout): Data {
  return new DataConstr(0, [
    new DataI(payout.maturation),
    contractsValueToData(payout.value),
    payoutStatusToData(payout.status),
  ]);
}

export function payoutFromData(data: Data): IPayout {
  const c = unConstr(data, "Payout");
  return {
    maturation: unInt(c.fields[0]),
    value: contractsValueFromData(c.fields[1]),
    status: payoutStatusFromData(c.fields[2]),
  };
}

export function vendorDatumToData(datum: IVendorDatum): Data {
  return new DataConstr(0, [
    multisigToData(datum.vendor),
    new DataList(datum.payouts.map(payoutToData)),
  ]);
}

export function vendorDatumFromData(data: Data): IVendorDatum {
  const c = unConstr(data, "VendorDatum");
  return {
    vendor: multisigFromData(c.fields[0]),
    payouts: unList(c.fields[1], "payouts").map(payoutFromData),
  };
}

// -------------------------------------------------------------------------
// configurations (script parameters)
// -------------------------------------------------------------------------

export interface ITreasuryPermissions {
  reorganize: TMultisigScript;
  sweep: TMultisigScript;
  fund: TMultisigScript;
  disburse: TMultisigScript;
}

export interface ITreasuryConfiguration {
  registry_token: string;
  permissions: ITreasuryPermissions;
  expiration: bigint;
  payout_upperbound: bigint;
}

export interface IVendorPermissions {
  pause: TMultisigScript;
  resume: TMultisigScript;
  modify: TMultisigScript;
}

export interface IVendorConfiguration {
  registry_token: string;
  permissions: IVendorPermissions;
  expiration: bigint;
}

export function treasuryConfigToData(config: ITreasuryConfiguration): Data {
  return new DataConstr(0, [
    bytes(config.registry_token),
    new DataConstr(0, [
      multisigToData(config.permissions.reorganize),
      multisigToData(config.permissions.sweep),
      multisigToData(config.permissions.fund),
      multisigToData(config.permissions.disburse),
    ]),
    new DataI(BigInt(config.expiration)),
    new DataI(BigInt(config.payout_upperbound)),
  ]);
}

export function vendorConfigToData(config: IVendorConfiguration): Data {
  return new DataConstr(0, [
    bytes(config.registry_token),
    new DataConstr(0, [
      multisigToData(config.permissions.pause),
      multisigToData(config.permissions.resume),
      multisigToData(config.permissions.modify),
    ]),
    new DataI(BigInt(config.expiration)),
  ]);
}

// -------------------------------------------------------------------------
// allowlist configuration
// -------------------------------------------------------------------------

export type TContractsCredential =
  | { VerificationKey: [string] }
  | { Script: [string] };

export interface IContractsAddress {
  payment_credential: TContractsCredential;
  stake_credential?: {
    Inline: [TContractsCredential];
  };
}

export interface IAllowlistConfig {
  registry_token: string;
  addresses: IContractsAddress[];
  deregistration: TMultisigScript;
}

function credentialToData(cred: TContractsCredential): Data {
  if ("VerificationKey" in cred)
    return new DataConstr(0, [bytes(cred.VerificationKey[0])]);
  return new DataConstr(1, [bytes(cred.Script[0])]);
}

function contractsAddressToData(address: IContractsAddress): Data {
  // `Option<Referenced<Credential>>`: None = constr 1, Some = constr 0.
  const stake = address.stake_credential
    ? new DataConstr(0, [
        new DataConstr(0, [
          credentialToData(address.stake_credential.Inline[0]),
        ]),
      ])
    : new DataConstr(1, []);
  return new DataConstr(0, [
    credentialToData(address.payment_credential),
    stake,
  ]);
}

export function allowlistConfigToData(config: IAllowlistConfig): Data {
  return new DataConstr(0, [
    bytes(config.registry_token),
    new DataList(config.addresses.map(contractsAddressToData)),
    multisigToData(config.deregistration),
  ]);
}

// -------------------------------------------------------------------------
// redeemers
// -------------------------------------------------------------------------

export type TTreasurySpendRedeemer =
  | "Reorganize"
  | "SweepTreasury"
  | { Fund: { amount: IContractsValue } }
  | { Disburse: { amount: IContractsValue } };

export function treasurySpendRedeemerToData(
  redeemer: TTreasurySpendRedeemer,
): Data {
  if (redeemer === "Reorganize") return new DataConstr(0, []);
  if (redeemer === "SweepTreasury") return new DataConstr(1, []);
  if ("Fund" in redeemer)
    return new DataConstr(2, [contractsValueToData(redeemer.Fund.amount)]);
  return new DataConstr(3, [contractsValueToData(redeemer.Disburse.amount)]);
}

export type TVendorSpendRedeemer =
  | "Withdraw"
  | { Adjudicate: { statuses: TPayoutStatus[] } }
  | "Modify"
  | "SweepVendor"
  | "Malformed";

export function vendorSpendRedeemerToData(
  redeemer: TVendorSpendRedeemer,
): Data {
  if (redeemer === "Withdraw") return new DataConstr(0, []);
  if (redeemer === "Modify") return new DataConstr(2, []);
  if (redeemer === "SweepVendor") return new DataConstr(3, []);
  if (redeemer === "Malformed") return new DataConstr(4, []);
  return new DataConstr(1, [
    new DataList(redeemer.Adjudicate.statuses.map(payoutStatusToData)),
  ]);
}

// -------------------------------------------------------------------------
// registry / oneshot
// -------------------------------------------------------------------------

export interface IScriptHashRegistry {
  treasury: TContractsCredential;
  vendor: TContractsCredential;
}

export function scriptHashRegistryToData(registry: IScriptHashRegistry): Data {
  return new DataConstr(0, [
    credentialToData(registry.treasury),
    credentialToData(registry.vendor),
  ]);
}

export interface IOutputReference {
  transaction_id: string;
  output_index: bigint;
}

export function outputReferenceToData(ref: IOutputReference): Data {
  return new DataConstr(0, [
    bytes(ref.transaction_id),
    new DataI(BigInt(ref.output_index)),
  ]);
}

/** The `Void` / unit redeemer: `constr 0 []`. */
export function voidData(): Data {
  return new DataConstr(0, []);
}
