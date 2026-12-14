/**
 * CIP-1694 transaction metadata (label 1694) built with buildooor's
 * `TxMetadatum` instead of blaze's `Metadatum`.
 *
 * The metadata body shapes themselves are plain interfaces, so they are
 * imported (type-only, so nothing from blaze is pulled in at runtime) from the
 * existing `src/metadata` tree rather than duplicated.
 */

import { splitStringByByteLength } from "@harmoniclabs/buildooor";
// `@harmoniclabs/cardano-ledger-ts` ships two copies of the metadata classes —
// `dist/tx/metadata/*` and `dist/eras/common/tx/metadata/*` — and its index
// re-exports the latter while `AuxiliaryData` (also from the index) is built
// against the former. Constructing metadata from the index therefore fails
// `AuxiliaryData`'s `instanceof` check inside `TxBuilder.build`. Both copies
// serialise identically, so we deliberately reach for the `dist/tx` ones that
// `AuxiliaryData` accepts. Revisit if upstream deduplicates the trees.
import {
  TxMetadatum,
  TxMetadatumInt,
  TxMetadatumList,
  TxMetadatumMap,
  TxMetadatumText,
} from "@harmoniclabs/cardano-ledger-ts/dist/tx/metadata/TxMetadatum.js";
import { TxMetadata } from "@harmoniclabs/cardano-ledger-ts/dist/tx/metadata/TxMetadata.js";

export { TxMetadata };
export type { TxMetadatum };

import type { IPause, IResume } from "../../src/metadata/types/adjudicate.js";
import type { IComplete } from "../../src/metadata/types/complete.js";
import type { IDisburse } from "../../src/metadata/types/disburse.js";
import type { IFund } from "../../src/metadata/types/fund.js";
import type { IInitialize } from "../../src/metadata/types/initialize-reorganize.js";
import type { IWithdraw } from "../../src/metadata/types/withdraw.js";
import type { TPermissions } from "./permission.js";

export const METADATA_LABEL = 1694n;

export interface IAnchor {
  anchorUrl: string;
  anchorDataHash: string;
}

export type TMetadataBody =
  | IPause
  | IResume
  | IFund
  | IInitialize
  | IWithdraw
  | IComplete
  | INewInstance
  | IDisburse;

/**
 * Redeclared (rather than imported) because the version in `src` types
 * `permissions` through the blaze-generated permission module.
 */
export interface INewInstance {
  event: "publish";
  label?: string;
  description?: string;
  expiration: bigint;
  payoutUpperbound: bigint;
  vendorExpiration: bigint;
  permissions: TPermissions;
  seedUtxo: {
    transaction_id: string;
    output_index: bigint;
  };
}

export interface ITransactionMetadata<B = TMetadataBody> {
  "@context": string;
  hashAlgorithm: "blake2b-256";
  body: B;
  comment?: string;
  txAuthor: string;
  instance: string;
}

export const METADATA_CONTEXT =
  "https://raw.githubusercontent.com/SundaeSwap-finance/treasury-contracts/refs/heads/main/offchain/src/metadata/context.jsonld";

/**
 * Metadata text entries are capped at 64 bytes, so anything longer becomes a
 * list of chunks split on character boundaries — the same shape blaze emits,
 * which is what the treasury UI expects to rejoin.
 */
function toMetadatum(value: unknown): TxMetadatum | undefined {
  if (typeof value === "string" || value instanceof String) {
    const str = value.toString();
    if (Buffer.from(str, "utf8").length <= 64) {
      return new TxMetadatumText(str);
    }
    return new TxMetadatumList(
      splitStringByByteLength(str, 64).map((c) => new TxMetadatumText(c)),
    );
  } else if (typeof value === "bigint" || typeof value === "number") {
    return new TxMetadatumInt(BigInt(value));
  } else if (Array.isArray(value)) {
    const items: TxMetadatum[] = [];
    for (const elem of value) {
      const converted = toMetadatum(elem);
      if (converted !== undefined) items.push(converted);
    }
    return new TxMetadatumList(items);
  } else if (
    typeof value === "object" &&
    !Array.isArray(value) &&
    value !== null
  ) {
    const entries: { k: TxMetadatum; v: TxMetadatum }[] = [];
    for (const [k, val] of Object.entries(value)) {
      const converted = toMetadatum(val);
      if (converted !== undefined) {
        entries.push({ k: new TxMetadatumText(k), v: converted });
      }
    }
    return new TxMetadatumMap(entries);
  } else if (value === undefined) {
    return undefined;
  }
  throw new Error(`Unrecognized type: ${value}`);
}

/** Builds the label-1694 metadatum for a transaction. */
export function toTxMetadatum(m: ITransactionMetadata<any>): TxMetadatum {
  const entries: { k: TxMetadatum; v: TxMetadatum }[] = [];
  const push = (key: string, value: TxMetadatum | undefined) => {
    if (value !== undefined)
      entries.push({ k: new TxMetadatumText(key), v: value });
  };

  push("@context", toMetadatum(m["@context"]));
  push("hashAlgorithm", new TxMetadatumText(m.hashAlgorithm));
  push("txAuthor", new TxMetadatumText(m.txAuthor));
  push("instance", new TxMetadatumText(m.instance));
  if ("comment" in m && m.comment) {
    push("comment", toMetadatum(m.comment));
  }
  const body = toMetadatum(m.body);
  if (body === undefined) {
    throw new Error("must have a body");
  }
  push("body", body);

  return new TxMetadatumMap(entries);
}
