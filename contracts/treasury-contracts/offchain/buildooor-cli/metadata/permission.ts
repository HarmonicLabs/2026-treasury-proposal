/**
 * The permission metadata vocabulary and its mapping to the on-chain
 * `TMultisigScript`.
 *
 * This mirrors `src/metadata/types/permission.ts`; it is duplicated rather
 * than imported because that module pulls in the blaze-generated blueprint
 * types, which is exactly what this CLI is avoiding.
 */

import type { TMultisigScript } from "../contracts/data";

export type TPermissionName =
  | "reorganize"
  | "sweep"
  | "fund"
  | "disburse"
  | "pause"
  | "resume"
  | "modify";

export interface ISignaturePermissionMetadata {
  label?: string;
  signature: { keyHash: string };
}

export interface IScriptPermissionMetadata {
  label?: string;
  script: { scriptHash: string };
}

export interface IThresholdPermissionMetadata {
  label?: string;
  atLeast: { required: bigint; scripts: TPermissionMetadata[] };
}

export interface IAllPermissionMetadata {
  label?: string;
  allOf: { scripts: TPermissionMetadata[] };
}

export interface IAnyPermissionMetadata {
  label?: string;
  anyOf: { scripts: TPermissionMetadata[] };
}

export interface IBeforePermissionMetadata {
  label?: string;
  before: { time: bigint };
}

export interface IAfterPermissionMetadata {
  label?: string;
  after: { time: bigint };
}

export type TPermissionMetadata =
  | ISignaturePermissionMetadata
  | IScriptPermissionMetadata
  | IThresholdPermissionMetadata
  | IAllPermissionMetadata
  | IAnyPermissionMetadata
  | IBeforePermissionMetadata
  | IAfterPermissionMetadata;

export type TPermissions = Record<
  TPermissionName,
  TPermissionMetadata | TPermissionName | null
>;

export function toMultisig(
  metadata: TPermissionMetadata | string | null,
  others?: Record<TPermissionName, TPermissionMetadata | string | null>,
): TMultisigScript {
  if (metadata === null) {
    return { AnyOf: { scripts: [] } };
  }
  if (typeof metadata === "string" || metadata instanceof String) {
    if (!others || !(metadata.toString() in others)) {
      throw new Error("Unrecognized permission name, or cycle detected");
    }
    return toMultisig(others[metadata.toString() as TPermissionName]);
  } else if ("signature" in metadata) {
    return { Signature: { key_hash: metadata.signature.keyHash } };
  } else if ("script" in metadata) {
    return { Script: { script_hash: metadata.script.scriptHash } };
  } else if ("atLeast" in metadata) {
    return {
      AtLeast: {
        required: BigInt(metadata.atLeast.required),
        scripts: metadata.atLeast.scripts.map((s) => toMultisig(s)),
      },
    };
  } else if ("allOf" in metadata) {
    return {
      AllOf: { scripts: metadata.allOf.scripts.map((s) => toMultisig(s)) },
    };
  } else if ("anyOf" in metadata) {
    return {
      AnyOf: { scripts: metadata.anyOf.scripts.map((s) => toMultisig(s)) },
    };
  } else if ("before" in metadata) {
    return { Before: { time: BigInt(metadata.before.time) } };
  } else if ("after" in metadata) {
    return { After: { time: BigInt(metadata.after.time) } };
  } else {
    throw new Error("Unsupported type");
  }
}

export function toPermission(multisig: TMultisigScript): TPermissionMetadata {
  if ("Signature" in multisig) {
    return { signature: { keyHash: multisig.Signature.key_hash } };
  } else if ("Script" in multisig) {
    return { script: { scriptHash: multisig.Script.script_hash } };
  } else if ("AtLeast" in multisig) {
    return {
      atLeast: {
        required: multisig.AtLeast.required,
        scripts: multisig.AtLeast.scripts.map(toPermission),
      },
    };
  } else if ("AllOf" in multisig) {
    return { allOf: { scripts: multisig.AllOf.scripts.map(toPermission) } };
  } else if ("AnyOf" in multisig) {
    return { anyOf: { scripts: multisig.AnyOf.scripts.map(toPermission) } };
  } else if ("Before" in multisig) {
    return { before: { time: multisig.Before.time } };
  } else if ("After" in multisig) {
    return { after: { time: multisig.After.time } };
  } else {
    throw new Error("Unsupported type");
  }
}

/**
 * Resolves a permission that may be a back-reference to another action
 * ("same as `fund`") into the concrete permission it stands for.
 */
export function getActualPermission(
  permission: TPermissionMetadata | TPermissionName | null,
  permissions: TPermissions,
): TPermissionMetadata {
  if (permission === null) {
    throw new Error("This action is disabled");
  }
  if (typeof permission === "string") {
    const actual = permissions[permission];
    if (typeof actual === "string") {
      throw new Error(`No metadata found for permission ${permission}`);
    }
    if (actual === null) {
      throw new Error(`Permission ${permission} is not allowed`);
    }
    return actual;
  }
  return permission;
}
