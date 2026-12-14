/**
 * Validation rules for disburse-config.json.
 *
 * This file decides where real funds go, so the tests lean on the rejection
 * cases: a typo or a wrong-network address must fail loudly rather than be
 * silently ignored.
 *
 * Run with: bun test ./buildooor-cli/tests/disburse-config.test.ts
 */

import { describe, expect, test } from "bun:test";

import {
  validateDisburseConfig,
  type IDisburseConfigJson,
} from "../config/disburse-config";
import { NetworkId } from "../contracts/scripts";

const KEY_A = "7f0e0f6fb80bbfada6e78876ebdf151b87d93630fd844cebd4e641de";
const KEY_B = "946a76ec4564f793d643cb13ff900f2ec578bcd521addab275af5ebb";
// base addresses over KEY_A/KEY_B, and an enterprise script address over KEY_A
const MAINNET_ADDR =
  "addr1q9lsurm0hq9mltdxu7y8d67lz5dc0kfkxr7cgn8t6nnyrh55dfmwc3ty77favs7tz0leqrewc4ute4fp4hdtyad0t6asm3atm0";
const TESTNET_ADDR =
  "addr_test1qplsurm0hq9mltdxu7y8d67lz5dc0kfkxr7cgn8t6nnyrh55dfmwc3ty77favs7tz0leqrewc4ute4fp4hdtyad0t6asc8qths";
const SCRIPT_ADDR =
  "addr1w9lsurm0hq9mltdxu7y8d67lz5dc0kfkxr7cgn8t6nnyrhsl5dun5";
const POLICY = "ad29afeb1b359ee5088d94c4d6d50c4b81b687493c4d603594dca51e";
const TX_ID =
  "b25cd3cae56bc7b0f96dab543de138e6d65847ee22c19cafff161dd06266acea";

function parse(json: unknown, network = NetworkId.Mainnet) {
  return validateDisburseConfig(json, "disburse-config.json", network);
}

const minimal: IDisburseConfigJson = {
  recipient: MAINNET_ADDR,
  amountLovelace: "1000000",
};

describe("accepts", () => {
  test("the minimal config", () => {
    const config = parse(minimal);
    expect(config.recipient.toString()).toBe(MAINNET_ADDR);
    expect(config.amount.lovelaces).toBe(1_000_000n);
    expect(config.after).toBe(false);
    expect(config.signers).toBeUndefined();
    expect(config.instance).toBeUndefined();
    expect(config.input).toBeUndefined();
  });

  test("a fully specified config", () => {
    const config = parse({
      ...minimal,
      instance: POLICY.toUpperCase(),
      input: `${TX_ID}#1`,
      signers: [KEY_A, KEY_B, KEY_A],
      after: true,
      datumCbor: "D87980",
    } satisfies IDisburseConfigJson);

    expect(config.instance).toBe(POLICY);
    expect(config.input).toEqual({ txId: TX_ID, index: 1 });
    // duplicates collapse, case normalizes
    expect(config.signers).toEqual([KEY_A, KEY_B]);
    expect(config.after).toBe(true);
    expect(config.datumCbor).toBe("d87980");
  });

  test("a numeric amount", () => {
    expect(
      parse({ ...minimal, amountLovelace: 2_500_000 }).amount.lovelaces,
    ).toBe(2_500_000n);
  });

  test("an amount beyond Number.MAX_SAFE_INTEGER as a string", () => {
    const huge = "9007199254740993";
    expect(parse({ ...minimal, amountLovelace: huge }).amount.lovelaces).toBe(
      BigInt(huge),
    );
  });

  test("a testnet address on a testnet provider", () => {
    expect(
      parse(
        { recipient: TESTNET_ADDR, amountLovelace: "1000000" },
        NetworkId.Testnet,
      ).recipient.toString(),
    ).toBe(TESTNET_ADDR);
  });
});

describe("rejects", () => {
  const cases: [string, unknown, RegExp][] = [
    ["a non-object", [minimal], /expected a JSON object/],
    ["null", null, /expected a JSON object/],
    [
      "an unknown field",
      { ...minimal, amount: "1000000" },
      /unrecognized field\(s\) amount/,
    ],
    [
      "a misspelled field",
      { ...minimal, reciepient: MAINNET_ADDR },
      /unrecognized field\(s\) reciepient/,
    ],
    ["a missing recipient", { amountLovelace: "1" }, /`recipient` is required/],
    [
      "a malformed recipient",
      { ...minimal, recipient: "addr1notanaddress" },
      /not a valid address/,
    ],
    [
      "a script recipient",
      { ...minimal, recipient: SCRIPT_ADDR },
      /must have a key-hash payment credential/,
    ],
    [
      "a testnet recipient on mainnet",
      { ...minimal, recipient: TESTNET_ADDR },
      /testnet address but the provider is on mainnet/,
    ],
    [
      "a missing amount",
      { recipient: MAINNET_ADDR },
      /`amountLovelace` is required/,
    ],
    [
      "a zero amount",
      { ...minimal, amountLovelace: "0" },
      /`amountLovelace` must be positive/,
    ],
    [
      "a negative amount",
      { ...minimal, amountLovelace: -1 },
      /whole number of lovelace|must be positive|safe integer/,
    ],
    [
      "a decimal amount",
      { ...minimal, amountLovelace: "1.5" },
      /whole number of lovelace/,
    ],
    [
      "an ada-denominated amount",
      { ...minimal, amountLovelace: 1.5 },
      /safe integer/,
    ],
    [
      // 2^53 + 1, which a JSON number cannot represent exactly
      "an unsafe numeric amount",
      { ...minimal, amountLovelace: Number("9007199254740993") },
      /safe integer/,
    ],
    [
      "a malformed instance",
      { ...minimal, instance: "abc" },
      /`instance` must be a 56-character hex/,
    ],
    [
      "a malformed input",
      { ...minimal, input: `${TX_ID}:1` },
      /must be of the form txId#index/,
    ],
    [
      "an empty signer list",
      { ...minimal, signers: [] },
      /omit it entirely to choose signers by prompt/,
    ],
    [
      "a malformed signer",
      { ...minimal, signers: [KEY_A, "nope"] },
      /array of 56-character hex key hashes/,
    ],
    [
      "a non-boolean after",
      { ...minimal, after: "yes" },
      /`after` must be a boolean/,
    ],
    [
      "an odd-length datum",
      { ...minimal, datumCbor: "d8798" },
      /hex-encoded Plutus datum/,
    ],
  ];

  for (const [name, json, message] of cases) {
    test(name, () => {
      expect(() => parse(json)).toThrow(message);
    });
  }

  test("error messages name the source file", () => {
    expect(() => parse({ ...minimal, after: "yes" })).toThrow(
      /^disburse-config\.json: /,
    );
  });
});
