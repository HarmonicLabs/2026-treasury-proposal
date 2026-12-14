/**
 * Recomputing a transaction's `script_data_hash` from its own CBOR.
 *
 * The hash covers `redeemers ‖ datums ‖ language_views`, so it goes stale
 * whenever the redeemers change (re-evaluated budgets, most often) or the
 * protocol's cost models are updated — and a node then rejects the transaction
 * even though everything else about it is fine.
 *
 * This works on the parsed CBOR rather than on a decoded `Tx`, for two reasons:
 *
 *  - the hash must be taken over the redeemer and datum bytes *as they appear
 *    in the transaction*, which is what the node hashes. Decoding and
 *    re-encoding through `TxWitnessSet` risks normalizing them into different
 *    bytes than the ones left in the file;
 *  - `Tx.fromCbor` cannot read a transaction carrying metadata at all, because
 *    `AuxiliaryData.fromCborObj` rejects the metadata-only auxiliary data that
 *    `toCborObj` produces (see the README).
 */

import {
  Cbor,
  CborArray,
  CborBytes,
  CborMap,
  CborUInt,
  blake2b_256,
  type CborMapEntry,
  type CborObj,
} from "@harmoniclabs/buildooor";
import {
  costModelsToLanguageViewCbor,
  type CostModels,
} from "@harmoniclabs/cardano-costmodels-ts";

/** `script_data_hash` is key 11 of the transaction body. */
export const SCRIPT_DATA_HASH_KEY = 11;

/** Witness-set keys, per the Conway CDDL. */
export const WITNESS_KEY = {
  plutusV1Scripts: 3,
  datums: 4,
  redeemers: 5,
  plutusV2Scripts: 6,
  plutusV3Scripts: 7,
} as const;

export type TPlutusVersion = "v1" | "v2" | "v3";

export interface IParsedTx {
  tx: CborArray;
  body: CborMap;
  witnesses: CborMap;
}

/** Splits a transaction's CBOR into the parts this module needs. */
export function parseTx(bytes: Uint8Array): IParsedTx {
  const tx = Cbor.parse(bytes);
  if (!(tx instanceof CborArray) || tx.array.length < 2) {
    throw new Error(
      "not a transaction: expected a CBOR array [body, witnesses, ...]",
    );
  }
  const [body, witnesses] = tx.array;
  if (!(body instanceof CborMap) || !(witnesses instanceof CborMap)) {
    throw new Error(
      "not a transaction: body and witness set must be CBOR maps",
    );
  }
  return { tx, body, witnesses };
}

export function mapEntry(map: CborMap, key: number): CborObj | undefined {
  return map.map.find((e) => e.k instanceof CborUInt && Number(e.k.num) === key)
    ?.v;
}

/**
 * The redeemers or datums subtree, or `undefined` when absent or empty.
 *
 * Conway allows redeemers as either a list or a map keyed by `[tag, index]`;
 * blaze emits the map form and buildooor the list form, so both are accepted.
 * buildooor's own `findWitnessKey` only looks for a `CborArray`, so it would
 * quietly treat map-form redeemers as absent and hash the transaction as
 * though it had none.
 */
export function scriptDataPart(
  witnesses: CborMap,
  key: number,
): CborObj | undefined {
  const value = mapEntry(witnesses, key);
  if (value instanceof CborArray) {
    return value.array.length === 0 ? undefined : value;
  }
  if (value instanceof CborMap) {
    return value.map.length === 0 ? undefined : value;
  }
  return undefined;
}

/** Plutus versions whose scripts are carried inline in the witness set. */
export function languagesInWitnessSet(witnesses: CborMap): TPlutusVersion[] {
  const present: TPlutusVersion[] = [];
  const has = (key: number) => {
    const value = mapEntry(witnesses, key);
    return value instanceof CborArray && value.array.length > 0;
  };
  if (has(WITNESS_KEY.plutusV1Scripts)) present.push("v1");
  if (has(WITNESS_KEY.plutusV2Scripts)) present.push("v2");
  if (has(WITNESS_KEY.plutusV3Scripts)) present.push("v3");
  return present;
}

export function languageViewsFor(
  costModels: CostModels,
  languages: TPlutusVersion[],
): Uint8Array {
  return costModelsToLanguageViewCbor(costModels, {
    mustHaveV1: languages.includes("v1"),
    mustHaveV2: languages.includes("v2"),
    mustHaveV3: languages.includes("v3"),
  });
}

/**
 * `blake2b256( redeemers ‖ datums ‖ language_views )`.
 *
 * `undefined` when the transaction has neither redeemers nor datums, in which
 * case it must not carry a script data hash at all.
 */
export function computeScriptDataHash(
  witnesses: CborMap,
  languageViews: Uint8Array,
): Uint8Array | undefined {
  const redeemers = scriptDataPart(witnesses, WITNESS_KEY.redeemers);
  const datums = scriptDataPart(witnesses, WITNESS_KEY.datums);

  if (redeemers === undefined && datums === undefined) return undefined;

  const scriptData =
    redeemers === undefined
      ? // datums but no redeemers: [ A0 | datums | A0 ]
        Uint8Array.from([0xa0, ...Cbor.encode(datums!), 0xa0])
      : Uint8Array.from([
          ...Cbor.encode(redeemers),
          ...(datums ? Cbor.encode(datums) : []),
          ...languageViews,
        ]);

  return Uint8Array.from(blake2b_256(scriptData));
}

/** The hash currently recorded in the body, if any. */
export function currentScriptDataHash(body: CborMap): CborBytes | undefined {
  const entry = mapEntry(body, SCRIPT_DATA_HASH_KEY);
  return entry instanceof CborBytes ? entry : undefined;
}

/**
 * A copy of the body with the script data hash replaced, or inserted in
 * numeric key order if it was absent.
 */
export function withScriptDataHash(body: CborMap, hash: Uint8Array): CborMap {
  const entry: CborMapEntry = {
    k: new CborUInt(SCRIPT_DATA_HASH_KEY),
    v: new CborBytes(hash),
  };

  const entries = [...body.map];
  const existing = entries.findIndex(
    (e) => e.k instanceof CborUInt && Number(e.k.num) === SCRIPT_DATA_HASH_KEY,
  );

  if (existing >= 0) {
    entries[existing] = entry;
  } else {
    const at = entries.findIndex(
      (e) => e.k instanceof CborUInt && Number(e.k.num) > SCRIPT_DATA_HASH_KEY,
    );
    entries.splice(at < 0 ? entries.length : at, 0, entry);
  }

  return new CborMap(entries);
}

/** The same transaction with only its script data hash replaced. */
export function txWithScriptDataHash(
  parsed: IParsedTx,
  hash: Uint8Array,
): CborArray {
  return new CborArray([
    withScriptDataHash(parsed.body, hash),
    ...parsed.tx.array.slice(1),
  ]);
}
