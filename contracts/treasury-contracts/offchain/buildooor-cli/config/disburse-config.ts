/**
 * `disburse-config.json` — a file form of the answers the `disburse` command
 * would otherwise prompt for.
 *
 * Validation is deliberately strict, including rejecting unknown keys: this
 * moves real funds, and a silently-ignored typo (`amount` for
 * `amountLovelace`, say) is worse than a hard failure.
 *
 * Only the buildooor CLI reads this; `../../cli` is unchanged.
 */

import { Address, CredentialType, Value } from "@harmoniclabs/buildooor";

import { NetworkId } from "../contracts/scripts";

export const DEFAULT_DISBURSE_CONFIG_FILE = "disburse-config.json";

/** The raw JSON shape, before validation. */
export interface IDisburseConfigJson {
  /** Registry token policy id of the instance, as keyed in metadata.json. */
  instance?: string;
  /** Treasury UTxO to spend, `txId#index`. */
  input?: string;
  /** Recipient bech32 address. Must be a key-hash payment credential. */
  recipient: string;
  /** Lovelace to disburse; a string to stay exact for large amounts. */
  amountLovelace: string | number;
  /**
   * Key hashes to declare as required signers. Every one of them must really
   * sign, so this is not defaulted — omit it to pick the signers by prompt.
   */
  signers?: string[];
  /** Build a post-expiration disbursement (valid *after* the expiry). */
  after?: boolean;
  /** Inline datum for the recipient output, as hex-encoded Plutus data. */
  datumCbor?: string;
}

/** The validated form the command consumes. */
export interface IDisburseConfig {
  instance?: string;
  input?: { txId: string; index: number };
  recipient: Address;
  amount: Value;
  signers?: string[];
  after: boolean;
  datumCbor?: string;
  /** Where it was read from, for error messages. */
  source: string;
}

const KNOWN_KEYS = new Set<keyof IDisburseConfigJson>([
  "instance",
  "input",
  "recipient",
  "amountLovelace",
  "signers",
  "after",
  "datumCbor",
]);

const HASH28 = /^[0-9a-fA-F]{56}$/;
const HEX = /^([0-9a-fA-F]{2})+$/;
const TX_OUT_REF = /^([0-9a-fA-F]{64})#(\d+)$/;

/**
 * Reads and validates a disburse config.
 *
 * With `required: false` (the default file) a missing file simply means "run
 * interactively" and `undefined` is returned; an explicitly requested file
 * that is missing is an error.
 */
export async function readDisburseConfig(
  filePath: string,
  opts: { required: boolean },
  network: NetworkId,
): Promise<IDisburseConfig | undefined> {
  const fs = await import("fs/promises");
  const path = await import("path");
  const resolved = path.resolve(filePath);

  let raw: string;
  try {
    raw = await fs.readFile(resolved, "utf-8");
  } catch (err) {
    if (!opts.required && (err as { code?: string })?.code === "ENOENT") {
      return undefined;
    }
    throw new Error(`Could not read ${resolved}: ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${resolved} is not valid JSON: ${(err as Error).message}`);
  }

  return validateDisburseConfig(parsed, resolved, network);
}

export function validateDisburseConfig(
  parsed: unknown,
  source: string,
  network: NetworkId,
): IDisburseConfig {
  const fail = (msg: string): never => {
    throw new Error(`${source}: ${msg}`);
  };

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return fail("expected a JSON object");
  }
  const json = parsed as Record<string, unknown>;

  const unknown = Object.keys(json).filter(
    (k) => !KNOWN_KEYS.has(k as keyof IDisburseConfigJson),
  );
  if (unknown.length > 0) {
    return fail(
      `unrecognized field(s) ${unknown.join(", ")}; expected any of ${[...KNOWN_KEYS].join(", ")}`,
    );
  }

  // ---- instance ----
  let instance: string | undefined;
  if (json.instance !== undefined) {
    if (typeof json.instance !== "string" || !HASH28.test(json.instance)) {
      return fail("`instance` must be a 56-character hex policy id");
    }
    instance = json.instance.toLowerCase();
  }

  // ---- input ----
  let input: { txId: string; index: number } | undefined;
  if (json.input !== undefined) {
    if (typeof json.input !== "string") {
      return fail("`input` must be a string of the form txId#index");
    }
    const match = TX_OUT_REF.exec(json.input);
    if (!match) {
      return fail(
        `\`input\` must be of the form txId#index, got ${JSON.stringify(json.input)}`,
      );
    }
    input = { txId: match[1].toLowerCase(), index: Number(match[2]) };
  }

  // ---- recipient ----
  if (typeof json.recipient !== "string" || json.recipient.length === 0) {
    return fail("`recipient` is required and must be a bech32 address");
  }
  let recipient: Address;
  try {
    recipient = Address.fromString(json.recipient);
  } catch {
    return fail(`\`recipient\` is not a valid address: ${json.recipient}`);
  }
  if (recipient.paymentCreds.type !== CredentialType.KeyHash) {
    return fail(
      "`recipient` must have a key-hash payment credential, not a script",
    );
  }
  const expectedNetwork = network === NetworkId.Mainnet ? "mainnet" : "testnet";
  if (recipient.network !== expectedNetwork) {
    return fail(
      `\`recipient\` is a ${recipient.network} address but the provider is on ${expectedNetwork}`,
    );
  }

  // ---- amount ----
  const rawAmount = json.amountLovelace;
  if (typeof rawAmount !== "string" && typeof rawAmount !== "number") {
    return fail("`amountLovelace` is required and must be a string or number");
  }
  if (typeof rawAmount === "number" && !Number.isSafeInteger(rawAmount)) {
    return fail(
      "`amountLovelace` is not a safe integer; use a string for large amounts",
    );
  }
  if (typeof rawAmount === "string" && !/^\d+$/.test(rawAmount)) {
    return fail("`amountLovelace` must be a whole number of lovelace");
  }
  const lovelace = BigInt(rawAmount);
  if (lovelace <= 0n) {
    return fail("`amountLovelace` must be positive");
  }

  // ---- signers ----
  let signers: string[] | undefined;
  if (json.signers !== undefined) {
    if (
      !Array.isArray(json.signers) ||
      json.signers.some((s) => typeof s !== "string" || !HASH28.test(s))
    ) {
      return fail("`signers` must be an array of 56-character hex key hashes");
    }
    if (json.signers.length === 0) {
      return fail(
        "`signers` is empty; omit it entirely to choose signers by prompt",
      );
    }
    signers = [
      ...new Set((json.signers as string[]).map((s) => s.toLowerCase())),
    ];
  }

  // ---- after ----
  if (json.after !== undefined && typeof json.after !== "boolean") {
    return fail("`after` must be a boolean");
  }

  // ---- datumCbor ----
  let datumCbor: string | undefined;
  if (json.datumCbor !== undefined) {
    if (typeof json.datumCbor !== "string" || !HEX.test(json.datumCbor)) {
      return fail("`datumCbor` must be a hex-encoded Plutus datum");
    }
    datumCbor = json.datumCbor.toLowerCase();
  }

  return {
    instance,
    input,
    recipient,
    amount: Value.lovelaces(lovelace),
    signers,
    after: json.after === true,
    datumCbor,
    source,
  };
}
