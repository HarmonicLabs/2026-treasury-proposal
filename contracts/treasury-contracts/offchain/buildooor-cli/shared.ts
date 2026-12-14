/**
 * Prompts, configuration loading and the transaction dialog — the buildooor
 * counterpart of `cli/shared.ts`.
 *
 * The prompt flow is deliberately identical to the blaze CLI, and it reads and
 * writes the same `metadata.json`, so the two can be used interchangeably on
 * the same instance.
 */

import {
  Address,
  CredentialType,
  Script,
  StakeAddress,
  Tx,
  UTxO,
  type AddressStr,
} from "@harmoniclabs/buildooor";
import { checkbox, input, select } from "@inquirer/prompts";
import clipboard from "clipboardy";

import {
  type IOutputReference,
  type ITreasuryConfiguration,
  type IVendorConfiguration,
  type TMultisigScript,
} from "./contracts/data";
import {
  constructScriptsFromBytes,
  getBurnAddress,
  loadScripts,
  NetworkId,
  oneshotMintScript,
  treasuryScript,
  vendorScript,
  type ICompiledScripts,
  type IConfigs,
} from "./contracts/scripts";
import {
  toMultisig,
  type TPermissionMetadata,
  type TPermissionName,
  type TPermissions,
} from "./metadata/permission";
import {
  METADATA_CONTEXT,
  type IAnchor,
  type INewInstance,
  type ITransactionMetadata,
} from "./metadata/tx-metadata";
import { BlockfrostProvider, GENESIS } from "./providers/blockfrost";
import { CustomProvider } from "./providers/custom";
import type { ITreasuryProvider } from "./providers/types";
import { resolveFromProjectRoot } from "./paths";
import { CliContext } from "./tx/context";

import type { IOutput } from "../src/metadata/types/initialize-reorganize.js";
import { ETransactionEvent } from "../src/metadata/types/events.js";

const BLOCKFROST_VAR = "BLOCKFROST_KEY";
const WALLET_VAR = "WALLET_ADDRESS";

// -------------------------------------------------------------------------
// on-disk instance registry (shared with the blaze CLI)
// -------------------------------------------------------------------------

export interface ICompiledScriptOnDisk<C> {
  config: C;
  script: string;
  scriptRef?: unknown;
  network: NetworkId;
}

export interface ICompiledScriptsOnDisk {
  treasuryScript: ICompiledScriptOnDisk<ITreasuryConfiguration>;
  vendorScript: ICompiledScriptOnDisk<IVendorConfiguration>;
}

export interface IOnDiskInstance {
  scripts?: ICompiledScriptsOnDisk;
  metadata?: ITransactionMetadata<INewInstance>;
}

const fileName = "metadata.json";

/**
 * `metadata.json` lives next to `.env`, at the offchain root, so the CLI reads
 * the same registry from whatever directory it is started in.
 */
function metadataPath(): string {
  return resolveFromProjectRoot(fileName);
}

export function bigIntReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export async function readMetadataFromFile(): Promise<
  Map<string, IOnDiskInstance>
> {
  const fs = await import("fs/promises");
  const data = await fs.readFile(metadataPath(), {
    encoding: "utf-8",
    flag: "a+",
  });

  if (data.trim() === "") {
    console.log("No metadata found, creating a new file.");
    return new Map<string, IOnDiskInstance>();
  }

  const obj = JSON.parse(data);
  const metadata = new Map<string, IOnDiskInstance>();
  for (const k of Object.keys(obj)) {
    if (!("scripts" in obj[k]) && !("metadata" in obj[k])) {
      throw new Error(
        `Invalid metadata format for key ${k}: missing scripts or metadata`,
      );
    }
    metadata.set(k, obj[k]);
  }
  return metadata;
}

export async function writeMetadataToFile(
  metadata: Map<string, IOnDiskInstance>,
): Promise<void> {
  const fs = await import("fs/promises");
  const obj = Object.create(null);
  for (const [k, v] of metadata) obj[k] = v;
  await fs.writeFile(metadataPath(), JSON.stringify(obj, bigIntReplacer, 2));
}

export function metaDataToConfig(
  metadata: ITransactionMetadata<INewInstance>,
): {
  treasuryConfig: ITreasuryConfiguration;
  vendorConfig: IVendorConfiguration;
} {
  const permissions = metadata.body.permissions;
  return {
    treasuryConfig: {
      registry_token: metadata.instance,
      permissions: {
        disburse: toMultisig(permissions.disburse, permissions),
        fund: toMultisig(permissions.fund, permissions),
        reorganize: toMultisig(permissions.reorganize, permissions),
        sweep: toMultisig(permissions.sweep, permissions),
      },
      expiration: BigInt(metadata.body.expiration),
      payout_upperbound: BigInt(metadata.body.payoutUpperbound),
    },
    vendorConfig: {
      registry_token: metadata.instance,
      permissions: {
        modify: toMultisig(permissions.modify, permissions),
        pause: toMultisig(permissions.pause, permissions),
        resume: toMultisig(permissions.resume, permissions),
      },
      expiration: BigInt(metadata.body.vendorExpiration),
    },
  };
}

export function metadataToScripts(
  network: NetworkId,
  metadata: ITransactionMetadata<INewInstance>,
): ICompiledScriptsOnDisk {
  const { treasuryConfig, vendorConfig } = metaDataToConfig(metadata);
  const scripts = loadScripts(network, treasuryConfig, vendorConfig);
  return {
    treasuryScript: {
      config: treasuryConfig,
      // the *raw* script bytes; wrapping them in cbor would change the hash
      script: Buffer.from(scripts.treasuryScript.script.bytes).toString("hex"),
      network,
    },
    vendorScript: {
      config: vendorConfig,
      script: Buffer.from(scripts.vendorScript.script.bytes).toString("hex"),
      network,
    },
  };
}

export async function registerMetadata(
  network: NetworkId,
  identifier: string,
  metadata: ITransactionMetadata<INewInstance>,
): Promise<void> {
  const existing = await readMetadataFromFile();
  existing.set(identifier, {
    scripts: metadataToScripts(network, metadata),
    metadata,
  });
  await writeMetadataToFile(existing);
}

// -------------------------------------------------------------------------
// provider / wallet
// -------------------------------------------------------------------------

export async function inputOrEnv(opts: {
  message: string;
  env: string;
  validate?: (a: string) => boolean | string | Promise<boolean | string>;
}): Promise<string> {
  if (process.env[opts.env] !== undefined) {
    return process.env[opts.env]!;
  }
  return await input(opts);
}

export async function maybeInput(opts: {
  message: string;
  validate?: (a: string) => boolean | string | Promise<boolean | string>;
}): Promise<string | undefined> {
  const resp = await input(opts);
  return resp === "" ? undefined : resp;
}

export async function getProvider(): Promise<ITreasuryProvider> {
  let providerType: string;

  if (process.env[BLOCKFROST_VAR] !== undefined) {
    console.log(
      `${BLOCKFROST_VAR} detected in env, assuming Blockfrost provider.`,
    );
    providerType = "blockfrost";
  } else {
    providerType = await select({
      message: "Select the provider type",
      choices: [
        { name: "Blockfrost", value: "blockfrost" },
        { name: "Custom", value: "custom" },
      ],
    });
  }

  switch (providerType) {
    case "blockfrost": {
      const key = await inputOrEnv({
        message: "Enter the Blockfrost project ID",
        env: BLOCKFROST_VAR,
        validate: (s) =>
          s.startsWith("preprod") ||
          s.startsWith("preview") ||
          s.startsWith("mainnet") ||
          "Project id must start with the network name",
      });
      return new BlockfrostProvider(key);
    }
    case "custom": {
      const network = await select({
        message: "Select which type of network this is",
        choices: [
          {
            name: "Preview",
            value: { networkId: NetworkId.Testnet, genesis: GENESIS.preview },
          },
          {
            name: "Preprod",
            value: { networkId: NetworkId.Testnet, genesis: GENESIS.preprod },
          },
          {
            name: "Mainnet",
            value: { networkId: NetworkId.Mainnet, genesis: GENESIS.mainnet },
          },
        ],
      });
      return new CustomProvider(network);
    }
    default:
      throw new Error("Invalid provider type");
  }
}

export async function getWalletAddress(): Promise<AddressStr> {
  return (await inputOrEnv({
    message: "Enter the address of the wallet",
    env: WALLET_VAR,
  })) as AddressStr;
}

/** The buildooor counterpart of `getBlazeInstance()`. */
export async function getContext(): Promise<CliContext> {
  const provider = await getProvider();
  return CliContext.from(provider, await getWalletAddress());
}

// -------------------------------------------------------------------------
// address / credential helpers
// -------------------------------------------------------------------------

export function isAddress(
  str: string,
  expectedType: CredentialType,
): true | string {
  if (str.startsWith("addr")) {
    try {
      const credType = Address.fromString(str).paymentCreds.type;
      if (credType !== expectedType) {
        return `Expecting a ${CredentialType[expectedType]} but got a ${CredentialType[credType]}`;
      }
      return true;
    } catch {
      return "Invalid address";
    }
  } else if (str.startsWith("stake")) {
    try {
      const credType = StakeAddress.fromString(str).toCredential().type;
      if (credType !== expectedType) {
        return `Expecting a ${CredentialType[expectedType]} but got a ${CredentialType[credType]}`;
      }
      return true;
    } catch {
      return "Invalid address";
    }
  }
  return "Unrecognized format";
}

export function isAddressOrHex(
  str: string,
  expectedType: CredentialType,
): true | string {
  if (/^[0-9a-fA-F]{56}$/.test(str)) return true;
  return isAddress(str, expectedType);
}

export function addressOrHexToHash(
  addressStr: string,
  expectedType: CredentialType,
): string {
  if (/^[0-9a-fA-F]{56}$/.test(addressStr)) return addressStr;

  if (addressStr.startsWith("addr")) {
    const creds = Address.fromString(addressStr).paymentCreds;
    if (creds.type !== expectedType) {
      throw new Error(
        `Expecting a ${CredentialType[expectedType]} address, but got ${CredentialType[creds.type]}`,
      );
    }
    return creds.hash.toString();
  }
  if (addressStr.startsWith("stake")) {
    const cred = StakeAddress.fromString(addressStr).toCredential();
    if (cred.type !== expectedType) {
      throw new Error(
        `Expecting a ${CredentialType[expectedType]} address, but got ${CredentialType[cred.type]}`,
      );
    }
    return cred.hash.toString();
  }
  throw new Error("Unrecognized format");
}

export function addressOrHexToPermission(
  label: string | undefined,
  addressStr: string,
  expectedType: CredentialType,
): TPermissionMetadata {
  const hash = addressOrHexToHash(addressStr, expectedType);
  switch (expectedType) {
    case CredentialType.KeyHash:
      return { label, signature: { keyHash: hash } };
    case CredentialType.Script:
      return { label, script: { scriptHash: hash } };
    default:
      throw new Error("Unrecognized credential type");
  }
}

// -------------------------------------------------------------------------
// permission prompts
// -------------------------------------------------------------------------

async function getConditionsFromList(
  permissions: TPermissionMetadata[],
  min: number,
): Promise<TPermissionMetadata[]> {
  return await checkbox({
    message: "Select the conditions that will be signing the transaction",
    choices: permissions.map((script) => ({
      name: script.label || JSON.stringify(script, bigIntReplacer),
      value: script,
    })),
    validate: (selected) =>
      selected.length >= min || `You must select at least ${min} conditions`,
  });
}

/**
 * Walks a permission tree and collects the key hashes that will actually sign,
 * asking which branch of any `anyOf`/`atLeast` is being used.
 */
export async function getSigners(
  ...permissions: TPermissionMetadata[]
): Promise<Set<string>> {
  let signers = new Set<string>();

  for (const permission of permissions) {
    if ("signature" in permission) {
      signers.add(permission.signature.keyHash);
    }

    if ("atLeast" in permission) {
      const scripts = await getConditionsFromList(
        permission.atLeast.scripts,
        Number(permission.atLeast.required),
      );
      for (const script of scripts) {
        signers = signers.union(await getSigners(script));
      }
    }

    if ("anyOf" in permission) {
      const scripts = await getConditionsFromList(permission.anyOf.scripts, 1);
      for (const script of scripts) {
        signers = signers.union(await getSigners(script));
      }
    }

    if ("allOf" in permission) {
      for (const script of permission.allOf.scripts) {
        signers = signers.union(await getSigners(script));
      }
    }
  }

  return signers;
}

export async function getOptional<T, O>(
  message: string,
  opts: O,
  call: (o: O) => Promise<T>,
): Promise<T | undefined> {
  const yes = await select({
    message,
    choices: [
      { name: "Yes", value: true },
      { name: "No", value: false },
    ],
  });
  return yes ? await call(opts) : undefined;
}

export async function getAnchor(): Promise<IAnchor> {
  return {
    anchorUrl: await input({
      message: "Enter the URL of the anchor (e.g., https://example.com/anchor)",
      validate: (url) => {
        try {
          new URL(url);
          return true;
        } catch {
          return "Invalid URL format";
        }
      },
    }),
    anchorDataHash: await input({
      message: "Enter the hash of the anchor data (hex format)",
      validate: (hash) =>
        /^[0-9a-fA-F]{64}$/.test(hash) ||
        "Hash must be a 64-character hexadecimal string",
    }),
  };
}

export async function getDate(
  title: string,
  defaultDate?: Date,
  min?: Date,
): Promise<Date> {
  const dateStr = await input({
    message: `${title} (Enter a date and time in the format 2006-01-02 15:04:05)`,
    default:
      defaultDate &&
      `${defaultDate.getUTCFullYear()}-${(defaultDate.getUTCMonth() + 1)
        .toString()
        .padStart(2, "0")}-${defaultDate
        .getUTCDate()
        .toString()
        .padStart(2, "0")} ${defaultDate
        .getHours()
        .toString()
        .padStart(2, "0")}:${defaultDate
        .getMinutes()
        .toString()
        .padStart(
          2,
          "0",
        )}:${defaultDate.getSeconds().toString().padStart(2, "0")}`,
    validate: function (str) {
      if (!/[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}/.test(str)) {
        return "Must be a valid date";
      }
      const date = new Date(str);
      if (date.valueOf() < Date.now().valueOf()) {
        return "That date is in the past!";
      }
      if (min && date.valueOf() <= min.valueOf()) {
        return `The date should be after ${new Date(min).toLocaleString()}`;
      }
      return true;
    },
  });
  return new Date(dateStr);
}

export async function getPermission(
  title: string,
  existing?: TPermissionName[],
  opts: { allowCancel: boolean } = { allowCancel: false },
): Promise<TPermissionMetadata | TPermissionName | null> {
  console.log(`\n${title}`);
  const msigType = await select({
    message: "Select the multisig type",
    choices: [
      { name: "Existing", value: "existing", disabled: !existing },
      { name: "Signature", value: "signature" },
      { name: "Script", value: "script" },
      { name: "Threshold", value: "threshold" },
      { name: "All", value: "all" },
      { name: "Any", value: "any" },
      { name: "Before", value: "before" },
      { name: "After", value: "after" },
    ].concat(opts.allowCancel ? [{ name: "Cancel", value: "cancel" }] : []),
  });

  switch (msigType) {
    case "cancel":
      return null;

    case "signature": {
      const label = await maybeInput({
        message: "Do you want to assign a human readable label to this key?",
      });
      const address = await input({
        message:
          "Enter a hexidecimal pubkey hash, or a bech32 encoded address. In the case of a base address, we will use the payment credential ",
        validate: (s) => isAddressOrHex(s, CredentialType.KeyHash),
      });
      return addressOrHexToPermission(label, address, CredentialType.KeyHash);
    }
    case "script": {
      const label = await maybeInput({
        message: "Do you want to assign a human readable label to this script?",
      });
      const script = await input({
        message:
          "Enter a hexidecimal script hash, or a bech32 encoded address. In the case of a base address, we will use the payment credential ",
        validate: (s) => isAddressOrHex(s, CredentialType.Script),
      });
      return addressOrHexToPermission(label, script, CredentialType.Script);
    }
    case "threshold": {
      const label = await maybeInput({
        message:
          "Do you want to assign a human readable label to this grouping?",
      });
      const threshold = await input({
        message: "At least how many sub-conditions must be true?",
        validate: (s) => /^\+?(0|[1-9]\d*)$/.test(s) || "Must be an integer",
      });
      return {
        label,
        atLeast: {
          required: BigInt(threshold),
          scripts: await getPermissionList(
            `We need a set of sub-conditions, at least ${threshold} of which must be true.`,
          ),
        },
      };
    }
    case "all": {
      const label = await maybeInput({
        message:
          "Do you want to assign a human readable label to this grouping?",
      });
      return {
        label,
        allOf: {
          scripts: await getPermissionList("Enter list of multisigscripts"),
        },
      };
    }
    case "any": {
      const label = await maybeInput({
        message:
          "Do you want to assign a human readable label to this grouping?",
      });
      return {
        label,
        anyOf: {
          scripts: await getPermissionList("Enter list of multisigscripts"),
        },
      };
    }
    case "before": {
      const label = await maybeInput({
        message:
          "Do you want to assign a human readable label to this criteria?",
      });
      const beforeTime = await getDate(
        "Before which date is this criteria is valid?",
      );
      return { label, before: { time: BigInt(beforeTime.valueOf()) } };
    }
    case "after": {
      const label = await maybeInput({
        message:
          "Do you want to assign a human readable label to this criteria?",
      });
      const afterTime = await getDate(
        "After which date is this criteria valid?",
      );
      return { label, after: { time: BigInt(afterTime.valueOf()) } };
    }
    case "existing":
      return (await select({
        message: "Reuse the permissions from which action?",
        choices: existing!.map((action) => ({
          name: action,
          value: action.toLowerCase(),
        })),
      })) as TPermissionName;
    default:
      throw new Error("Invalid multisig type");
  }
}

export async function getPermissionList(
  title: string,
): Promise<TPermissionMetadata[]> {
  console.log(`${title}`);
  const entryMethod: "csl" | "obo" = await select({
    message: "How would you like to enter the list of criteria?",
    choices: [
      { name: "Comma separated address list", value: "csl" },
      { name: "One by one", value: "obo" },
    ],
  });

  switch (entryMethod) {
    case "csl": {
      const addresses = await input({
        message:
          "Enter the hex pubkey hashes or addresses of the signature, separated by commas",
      });
      return addresses
        .split(",")
        .map((address) => address.trim())
        .map((address) =>
          addressOrHexToPermission(undefined, address, CredentialType.KeyHash),
        );
    }
    case "obo": {
      const msigList: TPermissionMetadata[] = [];
      let addMore = true;
      do {
        addMore = await select({
          message: "Add more criteria?",
          choices: [
            { name: "Yes", value: true },
            { name: "No", value: false },
          ],
        });
        if (addMore) {
          const msig = await getPermission("Next criteria", undefined, {
            allowCancel: true,
          });
          if (msig !== null) msigList.push(msig as TPermissionMetadata);
        }
      } while (addMore);
      return msigList;
    }
    default:
      throw new Error("Unreachable");
  }
}

export async function getPermissions(): Promise<TPermissions> {
  return {
    reorganize: await getPermission(
      "What permissions should be required to reorganize (split and merge) UTxOs?",
    ),
    sweep: await getPermission(
      "What permissions should be required to sweep funds back to the Cardano treasury early?",
      ["reorganize"],
    ),
    fund: await getPermission(
      "What permissions should be required to fund a new project?",
      ["reorganize", "sweep"],
    ),
    disburse: await getPermission(
      "What permissions should be required to disburse funds to an ARBITRARY address?",
      ["reorganize", "sweep", "fund"],
    ),
    pause: await getPermission(
      "What permissions should be required to pause a vendor payout?",
      ["reorganize", "sweep", "fund", "disburse"],
    ),
    resume: await getPermission(
      "What permissions should be required to resume a vendor payout?",
      ["reorganize", "sweep", "fund", "disburse", "pause"],
    ),
    modify: await getPermission(
      "What permissions should be required (in addition to the vendors approval) to modify a project?",
      ["reorganize", "sweep", "fund", "disburse", "resume"],
    ),
  };
}

// -------------------------------------------------------------------------
// configuration prompts
// -------------------------------------------------------------------------

export async function getTreasuryConfig(
  registryTokenPolicy: string | undefined,
  permissions: TPermissions,
): Promise<ITreasuryConfiguration> {
  registryTokenPolicy ??= await input({
    message: "Enter the registry token policy ID",
  });

  const treasuryExpiration = await getDate(
    "After which date should funds at the treasury script be swept back to the Cardano treasury?",
    new Date("2026-01-01 00:00:00"),
  );
  const payoutUpperbound = await getDate(
    "What should the maximum date for any vendor payout be?",
    new Date("2026-03-01 00:00:00"),
    treasuryExpiration,
  );

  return {
    registry_token: registryTokenPolicy,
    permissions: {
      disburse: toMultisig(permissions.disburse, permissions),
      fund: toMultisig(permissions.fund, permissions),
      reorganize: toMultisig(permissions.reorganize, permissions),
      sweep: toMultisig(permissions.sweep, permissions),
    },
    expiration: BigInt(treasuryExpiration.valueOf()),
    payout_upperbound: BigInt(payoutUpperbound.valueOf()),
  };
}

export async function getVendorConfig(
  registryTokenPolicy: string | undefined,
  payoutUpperbound: Date,
  permissions: TPermissions,
): Promise<IVendorConfiguration> {
  registryTokenPolicy ??= await input({
    message: "Enter the registry token policy ID",
  });

  const vendorExpiration = await getDate(
    "At which date should disputed payouts be swept back to the cardano treasury?",
    new Date("2026-06-01 00:00:00"),
    payoutUpperbound,
  );

  return {
    registry_token: registryTokenPolicy,
    permissions: {
      modify: toMultisig(permissions.modify, permissions),
      pause: toMultisig(permissions.pause, permissions),
      resume: toMultisig(permissions.resume, permissions),
    },
    expiration: BigInt(vendorExpiration.valueOf()),
  };
}

export async function getTransactionMetadata<MetadataBody>(
  instance: string,
  body: MetadataBody,
  // When provided, the author/comment prompts are skipped and these values are
  // used instead. `txAuthor` accepts a pubkey hash or a bech32 address (the
  // payment credential is extracted, same as the interactive prompt).
  nonInteractive?: { txAuthor: string; comment?: string },
): Promise<ITransactionMetadata<MetadataBody>> {
  return {
    "@context": METADATA_CONTEXT,
    hashAlgorithm: "blake2b-256",
    body,
    instance,
    txAuthor: addressOrHexToHash(
      nonInteractive
        ? nonInteractive.txAuthor
        : await input({
            message:
              "Enter a hexidecimal pubkey hash, or a bech32 encoded address for the author of this transaction",
            validate: (s) => isAddressOrHex(s, CredentialType.KeyHash),
          }),
      CredentialType.KeyHash,
    ),
    comment: nonInteractive
      ? nonInteractive.comment
      : await maybeInput({
          message: "An arbitrary comment you'd like to attach?",
        }),
  };
}

export async function configToMetaData(
  instance: string,
  treasuryConfig: ITreasuryConfiguration,
  vendorConfig: IVendorConfiguration,
  permissions: TPermissions,
  seedUtxo: IOutputReference,
): Promise<ITransactionMetadata<INewInstance>> {
  return await getTransactionMetadata<INewInstance>(instance, {
    event: ETransactionEvent.PUBLISH as INewInstance["event"],
    expiration: treasuryConfig.expiration,
    payoutUpperbound: treasuryConfig.payout_upperbound,
    vendorExpiration: vendorConfig.expiration,
    label: await maybeInput({
      message: "Human readable label for this instance?",
    }),
    description: await maybeInput({
      message: "Longer human readable description for this treasury instance?",
    }),
    permissions,
    seedUtxo,
  });
}

// -------------------------------------------------------------------------
// utxo prompts
// -------------------------------------------------------------------------

function describeUtxo(utxo: UTxO): string {
  return `${utxo.utxoRef.id.toString()}#${utxo.utxoRef.index}: ${utxo.resolved.value.lovelaces.toString()}`;
}

export async function selectUtxo(utxos: UTxO[]): Promise<UTxO> {
  if (utxos.length === 0) {
    throw new Error("No UTxOs available to select from");
  }
  const index = await select({
    message: "Select a UTxO to use",
    choices: utxos.map((utxo, i) => ({ name: describeUtxo(utxo), value: i })),
  });
  return utxos[index];
}

export async function selectUtxos(utxos: UTxO[]): Promise<UTxO[]> {
  if (utxos.length === 0) {
    throw new Error("No UTxOs available to select from");
  }
  const indices = await checkbox({
    message: "Select UTxO(s) to use",
    choices: utxos.map((utxo, i) => ({ name: describeUtxo(utxo), value: i })),
  });
  return indices.map((i) => utxos[i]);
}

export async function getOutputs(): Promise<{
  amounts: bigint[];
  outputs: Record<number, IOutput>;
}> {
  const outputs: Record<number, IOutput> = {};
  const amounts: bigint[] = [];
  let outputIndex = 0;

  for (;;) {
    const amount = await input({
      message: `Enter the amount (in lovelace) for output ${outputIndex} (or leave empty to finish):`,
      validate: (value) => {
        if (value === "") return true;
        return parseInt(value, 10) > 0 ? true : `Must be a positive number`;
      },
    });
    if (amount === "") break;

    amounts[outputIndex] = BigInt(amount);
    outputs[outputIndex] = {
      identifier: await input({
        message: `Enter a unique identifier for output ${outputIndex}:`,
        validate: (value) =>
          value.trim() !== "" ? true : "Identifier cannot be empty",
      }),
      label: await maybeInput({
        message: `Enter a human readable label for output ${outputIndex} (optional):`,
      }),
    } as IOutput;
    outputIndex++;
  }

  return { amounts, outputs };
}

// -------------------------------------------------------------------------
// instance selection
// -------------------------------------------------------------------------

export interface ILoadedInstance {
  configs: IConfigs;
  scripts: ICompiledScripts;
  metadata?: ITransactionMetadata<INewInstance>;
}

/**
 * Builds the configs and scripts for one saved instance, without prompting.
 * `key` is the registry token policy id it is filed under in metadata.json.
 */
export async function getConfigsForInstance(
  ctx: CliContext,
  key: string,
): Promise<ILoadedInstance> {
  const instanceMap = await readMetadataFromFile();
  const instance = instanceMap.get(key);
  if (!instance) {
    const known = Array.from(instanceMap.keys());
    throw new Error(
      `No instance ${key} in metadata.json${
        known.length > 0 ? `; known instances: ${known.join(", ")}` : ""
      }`,
    );
  }
  return loadInstance(ctx, key, instance);
}

function loadInstance(
  ctx: CliContext,
  key: string,
  instance: IOnDiskInstance,
): ILoadedInstance {
  if (instance.scripts) {
    return {
      configs: {
        treasury: instance.scripts.treasuryScript.config,
        vendor: instance.scripts.vendorScript.config,
      },
      scripts: constructScriptsFromBytes(
        instance.scripts.treasuryScript.network,
        instance.scripts.treasuryScript.config,
        instance.scripts.treasuryScript.script,
        instance.scripts.vendorScript.config,
        instance.scripts.vendorScript.script,
      ),
      metadata: instance.metadata,
    };
  }

  if (instance.metadata) {
    const { treasuryConfig, vendorConfig } = metaDataToConfig(
      instance.metadata,
    );
    return {
      configs: { treasury: treasuryConfig, vendor: vendorConfig },
      scripts: loadScripts(ctx.network, treasuryConfig, vendorConfig),
      metadata: instance.metadata,
    };
  }

  throw new Error(
    `Metadata for ${key} does not contain any scripts or metadata`,
  );
}

export async function getConfigs(ctx: CliContext): Promise<ILoadedInstance> {
  const choice = await select({
    message: "Select saved configuration or register a new one",
    choices: [
      { name: "Select from existing instances", value: "select" },
      { name: "Register a new instance", value: "register" },
    ],
  });

  if (choice === "register") {
    return await registerNewInstance(ctx);
  }

  const instanceMap = await readMetadataFromFile();
  const instanceChoices = Array.from(instanceMap.entries()).map(
    ([key, value]) => ({ name: value.metadata?.body.label || key, value: key }),
  );
  if (instanceChoices.length === 0) {
    console.log("No saved instances found. Please register a new instance.");
    return await registerNewInstance(ctx);
  }

  const selectedKey = await select({
    message: "Select a saved instance",
    choices: instanceChoices,
  });
  const instance = instanceMap.get(selectedKey);
  if (!instance) {
    throw new Error(`Metadata for ${selectedKey} not found`);
  }

  return loadInstance(ctx, selectedKey, instance);
}

async function registerNewInstance(ctx: CliContext): Promise<{
  configs: IConfigs;
  scripts: ICompiledScripts;
  metadata: ITransactionMetadata<INewInstance>;
}> {
  let utxoChoice: string;
  if (process.env[WALLET_VAR] !== undefined) {
    console.log(
      `${WALLET_VAR} detected in env, assuming UTxO selection from wallet.`,
    );
    utxoChoice = "select";
  } else {
    utxoChoice = await select({
      message: "How do you want to declare the bootstrap UTxO?",
      choices: [
        { name: "Manual", value: "manual" },
        { name: "Select from wallet", value: "select" },
        { name: "Use a random one", value: "random" },
      ],
    });
  }

  let utxo: string;
  if (utxoChoice === "manual") {
    utxo = await input({
      message:
        "Enter some transaction output (txId#idx) to spend to ensure the registry NFT is unique ",
      validate: (value) =>
        /[0-9A-Fa-f]{64}#[0-9]+/.test(value) ||
        "Should be in the format txId#idx",
    });
  } else {
    const utxos = await ctx.provider.getUnspentOutputs(ctx.walletAddress);
    if (utxos.length === 0) {
      throw new Error("No UTxOs available in the wallet");
    }
    const selected =
      utxoChoice === "select" ? await selectUtxo(utxos) : utxos[0];
    utxo = `${selected.utxoRef.id.toString()}#${selected.utxoRef.index}`;
  }

  const bootstrapUtxo: IOutputReference = {
    transaction_id: utxo.split("#")[0],
    output_index: BigInt(utxo.split("#")[1]),
  };

  const registryToken = oneshotMintScript(bootstrapUtxo);
  console.log(`Registry token policy ID: ${registryToken.hash.toString()}`);

  console.log(`Now lets configure the permissions`);
  const permissions = await getPermissions();

  const treasuryConfig = await getTreasuryConfig(
    registryToken.hash.toString(),
    permissions,
  );
  console.log(
    `Treasury script policy ID: ${treasuryScript(treasuryConfig).hash.toString()}`,
  );

  const vendorConfig = await getVendorConfig(
    registryToken.hash.toString(),
    new Date(Number(treasuryConfig.payout_upperbound)),
    permissions,
  );
  console.log(
    `Vendor script policy ID: ${vendorScript(vendorConfig).hash.toString()}`,
  );

  const metadata = await configToMetaData(
    treasuryConfig.registry_token,
    treasuryConfig,
    vendorConfig,
    permissions,
    bootstrapUtxo,
  );
  await registerMetadata(ctx.network, treasuryConfig.registry_token, metadata);

  return {
    configs: { treasury: treasuryConfig, vendor: vendorConfig },
    scripts: loadScripts(ctx.network, treasuryConfig, vendorConfig),
    metadata,
  };
}

// -------------------------------------------------------------------------
// deploying reference scripts
// -------------------------------------------------------------------------

/**
 * Parks the given scripts as reference scripts at the burn address, optionally
 * registering their stake credentials (needed before the withdraw-zero trick
 * can be used against them).
 */
export async function deployTransaction(
  ctx: CliContext,
  scripts: Script[],
  register = false,
): Promise<Tx> {
  const tx = ctx.newTransaction();
  const burnAddress = getBurnAddress(ctx.network);

  for (const script of scripts) {
    // the script dominates the output size, so ask for its exact min-utxo
    tx.payTo(
      burnAddress,
      tx.minimumLovelacesFor({ address: burnAddress, refScript: script }),
      undefined,
      script,
    );
  }

  if (register) {
    for (const script of scripts) {
      tx.registerStake(script.hash.toString());
    }
  }

  return tx.build();
}

// -------------------------------------------------------------------------
// transaction dialog
// -------------------------------------------------------------------------

export async function transactionDialog(
  network: NetworkId,
  txCbor: string,
  expanded: boolean,
  allowSubmitToApi = true,
): Promise<void> {
  const choices = [
    { name: "Copy tx cbor", value: "copy" },
    { name: "Save to file", value: "save" },
  ];
  if (allowSubmitToApi) {
    choices.push({ name: "Submit to API", value: "submit" });
  }

  if (expanded) {
    console.log("Transaction cbor: ", txCbor);
  } else {
    console.log("Transaction cbor: ", `${txCbor.slice(0, 50)}...`);
    choices.push({ name: "Expand", value: "expand" });
  }
  choices.push({ name: "Back", value: "back" });

  for (;;) {
    try {
      const choice = await select({ message: "Select an option", choices });
      switch (choice) {
        case "copy":
          try {
            clipboard.writeSync(txCbor);
            await select({
              message: "Transaction cbor copied to clipboard.",
              choices: [
                { name: "Press enter to continue.", value: "continue" },
              ],
            });
          } catch {
            console.log("Failed to copy to clipboard; expand the cbor instead");
            expanded = true;
          }
          break;
        case "save": {
          const fs = await import("fs/promises");
          const path = await import("path");
          const filePath = await input({
            message: "Enter file path to save the transaction",
            default: "tx.unsigned",
          });
          const envelope = JSON.stringify(
            {
              type: "Unwitnessed Tx ConwayEra",
              description: "",
              cborHex: txCbor,
            },
            null,
            2,
          );
          await fs.writeFile(path.resolve(filePath), envelope);
          console.log(`Transaction saved to ${path.resolve(filePath)}`);
          break;
        }
        case "submit": {
          const url =
            network === NetworkId.Testnet
              ? "https://api.treasury.preview.sundae.fi/graphql"
              : "https://api.treasury.sundae.fi/graphql";
          const query = `
          mutation {
            newTransaction(tx: {
              label: "${await input({ message: "What label should the tx have in the UI?" })}",
              cborHex: "${txCbor}"
            }) {
              ok
            }
          }
        `;
          const resp = await fetch(url, {
            method: "POST",
            body: JSON.stringify({ query }),
          });
          console.log(await resp.json());
          break;
        }
        case "back":
          return;
        case "expand":
          console.log("Transaction cbor: ", txCbor);
          expanded = true;
          break;
        default:
          throw new Error("Unreachable");
      }
    } catch (err) {
      console.error("Encountered some error: ", err);
      continue;
    }
  }
}

/** Hex cbor for a built transaction. */
export function txToCborHex(tx: Tx): string {
  return Buffer.from(tx.toCborBytes()).toString("hex");
}

export type { TMultisigScript };
