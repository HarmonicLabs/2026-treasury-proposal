/**
 * Reading the parts of a serialized transaction back out of its CBOR.
 *
 * Deliberately not `Tx.fromCbor`: that cannot read a transaction carrying
 * metadata (`AuxiliaryData.fromCborObj` rejects the metadata-only auxiliary
 * data that `toCborObj` produces — see the README), which is most of the
 * transactions this CLI produces.
 */

import {
  Cbor,
  CborArray,
  CborBytes,
  CborMap,
  CborNegInt,
  CborTag,
  CborUInt,
  Script,
  ScriptType,
  TxOut,
  TxOutRef,
  UTxO,
  type Address,
  type CborObj,
} from "@harmoniclabs/buildooor";
import { TxMetadata } from "@harmoniclabs/cardano-ledger-ts/dist/tx/metadata/TxMetadata.js";
import { toHex } from "@harmoniclabs/uint8array-utils";

import { mapEntry, WITNESS_KEY, type IParsedTx } from "./script-data-hash";

/** Transaction body keys, per the Conway CDDL. */
export const BODY_KEY = {
  inputs: 0,
  outputs: 1,
  fee: 2,
  invalidHereafter: 3,
  certificates: 4,
  withdrawals: 5,
  auxiliaryDataHash: 7,
  validityStart: 8,
  mint: 9,
  scriptDataHash: 11,
  collateralInputs: 13,
  requiredSigners: 14,
  networkId: 15,
  collateralReturn: 16,
  totalCollateral: 17,
  referenceInputs: 18,
  votingProcedures: 19,
  proposalProcedures: 20,
} as const;

/** Redeemer purposes, per the Conway CDDL. */
export enum ERedeemerTag {
  Spend = 0,
  Mint = 1,
  Cert = 2,
  Withdrawal = 3,
  Voting = 4,
  Proposing = 5,
}

/**
 * Conway wraps `set<...>` in tag 258. Older encoders emit a bare array, so
 * both are unwrapped here.
 */
export function unwrapSet(value: CborObj | undefined): CborArray | undefined {
  const inner =
    value instanceof CborTag && Number(value.tag) === 258 ? value.data : value;
  return inner instanceof CborArray ? inner : undefined;
}

export function bodyEntry(body: CborMap, key: number): CborObj | undefined {
  return mapEntry(body, key);
}

export function bodySet(body: CborMap, key: number): CborArray | undefined {
  return unwrapSet(mapEntry(body, key));
}

function asBigInt(value: CborObj | undefined): bigint | undefined {
  if (value instanceof CborUInt) return value.num;
  if (value instanceof CborNegInt) return value.num;
  return undefined;
}

export function bodyUInt(body: CborMap, key: number): bigint | undefined {
  return asBigInt(mapEntry(body, key));
}

export function txOutRefs(set: CborArray | undefined): TxOutRef[] {
  return (set?.array ?? []).map((entry) =>
    TxOutRef.fromCborObj(entry as never),
  );
}

/**
 * Canonical input order. Redeemer indices address the *sorted* input set, not
 * the order the inputs happen to be serialized in — the two differ in practice
 * (blaze does not pre-sort), so getting this wrong silently attaches a
 * redeemer to the wrong input.
 */
export function sortTxOutRefs(refs: TxOutRef[]): TxOutRef[] {
  return [...refs].sort((a, b) => {
    const ida = a.id.toString();
    const idb = b.id.toString();
    if (ida !== idb) return ida < idb ? -1 : 1;
    return a.index - b.index;
  });
}

export function decodeOutputs(body: CborMap): TxOut[] {
  const outputs = mapEntry(body, BODY_KEY.outputs);
  if (!(outputs instanceof CborArray)) return [];
  return outputs.array.map((out) => TxOut.fromCborObj(out as never));
}

export function requiredSigners(body: CborMap): string[] {
  return (bodySet(body, BODY_KEY.requiredSigners)?.array ?? []).map((s) => {
    if (!(s instanceof CborBytes)) throw new Error("malformed required signer");
    return toHex(s.buffer);
  });
}

export interface IDecodedRedeemer {
  tag: ERedeemerTag;
  index: number;
  data: CborObj;
  memory: bigint;
  steps: bigint;
}

/**
 * Redeemers from either Conway encoding: a list of
 * `[tag, index, data, ex_units]`, or a map of `[tag, index] => [data, ex_units]`
 * (which is what blaze emits).
 */
export function decodeRedeemers(witnesses: CborMap): IDecodedRedeemer[] {
  const value = mapEntry(witnesses, WITNESS_KEY.redeemers);
  const out: IDecodedRedeemer[] = [];

  const exUnits = (units: CborObj): { memory: bigint; steps: bigint } => {
    if (!(units instanceof CborArray) || units.array.length < 2) {
      throw new Error("malformed redeemer ex units");
    }
    return {
      memory: asBigInt(units.array[0]) ?? 0n,
      steps: asBigInt(units.array[1]) ?? 0n,
    };
  };

  if (value instanceof CborArray) {
    for (const entry of value.array) {
      if (!(entry instanceof CborArray) || entry.array.length < 4) {
        throw new Error("malformed list-form redeemer");
      }
      out.push({
        tag: Number(asBigInt(entry.array[0])) as ERedeemerTag,
        index: Number(asBigInt(entry.array[1])),
        data: entry.array[2],
        ...exUnits(entry.array[3]),
      });
    }
  } else if (value instanceof CborMap) {
    for (const { k, v } of value.map) {
      if (!(k instanceof CborArray) || !(v instanceof CborArray)) {
        throw new Error("malformed map-form redeemer");
      }
      out.push({
        tag: Number(asBigInt(k.array[0])) as ERedeemerTag,
        index: Number(asBigInt(k.array[1])),
        data: v.array[0],
        ...exUnits(v.array[1]),
      });
    }
  }

  return out;
}

export function findRedeemer(
  redeemers: IDecodedRedeemer[],
  tag: ERedeemerTag,
  index: number,
): IDecodedRedeemer | undefined {
  return redeemers.find((r) => r.tag === tag && r.index === index);
}

/** Plutus scripts carried inline in the witness set, keyed by script hash. */
export function inlineScripts(witnesses: CborMap): Map<string, Script> {
  const byHash = new Map<string, Script>();
  const versions = [
    [WITNESS_KEY.plutusV1Scripts, ScriptType.PlutusV1],
    [WITNESS_KEY.plutusV2Scripts, ScriptType.PlutusV2],
    [WITNESS_KEY.plutusV3Scripts, ScriptType.PlutusV3],
  ] as const;

  for (const [key, type] of versions) {
    for (const entry of unwrapSet(mapEntry(witnesses, key))?.array ?? []) {
      if (!(entry instanceof CborBytes)) {
        throw new Error("malformed inline plutus script in the witness set");
      }
      const script = new Script(type, entry.buffer);
      byHash.set(script.hash.toString(), script);
    }
  }
  return byHash;
}

export interface IMintEntry {
  policy: string;
  assets: { name: string; quantity: bigint }[];
}

/** The `mint` field, with policies in canonical (sorted) order. */
export function decodeMint(body: CborMap): IMintEntry[] {
  const mint = mapEntry(body, BODY_KEY.mint);
  if (!(mint instanceof CborMap)) return [];

  return mint.map
    .map(({ k, v }) => {
      if (!(k instanceof CborBytes) || !(v instanceof CborMap)) {
        throw new Error("malformed mint field");
      }
      return {
        policy: toHex(k.buffer),
        assets: v.map.map((asset) => {
          if (!(asset.k instanceof CborBytes)) {
            throw new Error("malformed mint asset name");
          }
          return {
            name: toHex(asset.k.buffer),
            quantity: asBigInt(asset.v) ?? 0n,
          };
        }),
      };
    })
    .sort((a, b) => (a.policy < b.policy ? -1 : a.policy > b.policy ? 1 : 0));
}

export interface IWithdrawalEntry {
  /** Raw reward-account bytes, header byte included. */
  rewardAccount: string;
  amount: bigint;
}

/** The `withdrawals` field, in canonical (sorted) order. */
export function decodeWithdrawals(body: CborMap): IWithdrawalEntry[] {
  const withdrawals = mapEntry(body, BODY_KEY.withdrawals);
  if (!(withdrawals instanceof CborMap)) return [];

  return withdrawals.map
    .map(({ k, v }) => {
      if (!(k instanceof CborBytes)) {
        throw new Error("malformed withdrawal reward account");
      }
      return { rewardAccount: toHex(k.buffer), amount: asBigInt(v) ?? 0n };
    })
    .sort((a, b) =>
      a.rewardAccount < b.rewardAccount
        ? -1
        : a.rewardAccount > b.rewardAccount
          ? 1
          : 0,
    );
}

/**
 * Label → metadatum from the auxiliary data, or an empty map when there is
 * none. Parsed by hand because `AuxiliaryData.fromCborObj` cannot read
 * metadata-only auxiliary data.
 */
export function decodeMetadata(parsed: IParsedTx): Map<bigint, CborObj> {
  const out = new Map<bigint, CborObj>();
  const aux = parsed.tx.array[3];
  if (aux === undefined) return out;

  // conway: tag 259 over a map whose key 0 is the metadata; shelley: a bare map
  let metadataObj: CborObj | undefined;
  if (aux instanceof CborTag && Number(aux.tag) === 259) {
    if (!(aux.data instanceof CborMap)) return out;
    metadataObj = mapEntry(aux.data, 0);
  } else if (aux instanceof CborMap) {
    metadataObj = aux;
  } else if (aux instanceof CborArray) {
    metadataObj = aux.array[0];
  }

  if (!(metadataObj instanceof CborMap)) return out;
  for (const { k, v } of metadataObj.map) {
    const label = asBigInt(k);
    if (label !== undefined) out.set(label, v);
  }
  return out;
}

/** Re-reads a metadatum through the class `AuxiliaryData` will accept. */
export function metadatumFromCborObj(label: bigint, value: CborObj) {
  const wrapped = TxMetadata.fromCborObj(
    new CborMap([{ k: new CborUInt(label), v: value }]),
  );
  return wrapped.metadata[label.toString()];
}

/**
 * The output to treat as change: the last one paying `changeAddress` with
 * neither a datum nor a reference script.
 *
 * Address alone cannot identify change — a disbursement back to the signing
 * wallet looks exactly like it — so "last" is the tie-breaker, since builders
 * append change. Callers should report the choice and allow an override.
 */
export function pickChangeOutput(
  outputs: TxOut[],
  changeAddress: Address,
): number | undefined {
  for (let i = outputs.length - 1; i >= 0; i--) {
    const out = outputs[i];
    if (
      out.address.toString() === changeAddress.toString() &&
      out.datum === undefined &&
      out.refScript === undefined
    ) {
      return i;
    }
  }
  return undefined;
}

/**
 * Locates the script for a hash: first among the reference inputs, then among
 * the scripts carried inline in the witness set.
 */
export function scriptSourceFor(
  hash: string,
  refInputs: UTxO[],
  inline: Map<string, Script>,
  what: string,
): UTxO | Script {
  const ref = refInputs.find(
    (u) => u.resolved.refScript?.hash.toString() === hash,
  );
  if (ref) return ref;

  const script = inline.get(hash);
  if (script) return script;

  throw new Error(
    `${what} needs script ${hash}, which is neither attached to a reference ` +
      `input nor carried in the witness set`,
  );
}

/** Hex of a CBOR subtree, for reporting. */
export function subtreeHex(value: CborObj): string {
  return toHex(Cbor.encode(value));
}
