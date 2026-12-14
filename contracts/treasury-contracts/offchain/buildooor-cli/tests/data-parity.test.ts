/**
 * Proves the hand-written buildooor codecs in `buildooor-cli/contracts/data.ts`
 * produce the same Plutus data as the generated blaze schemas.
 *
 * Run with: bun test ./buildooor-cli/tests/data-parity.test.ts
 */

import { describe, expect, test } from "bun:test";
import * as Data from "@blaze-cardano/data";
import {
  dataFromCbor,
  dataToCbor,
  type Data as BData,
} from "@harmoniclabs/buildooor";
import { toHex } from "@harmoniclabs/uint8array-utils";

import {
  MultisigScript as BlazeMultisigScript,
  Payout as BlazePayout,
  ScriptHashRegistry as BlazeScriptHashRegistry,
  TreasuryConfiguration as BlazeTreasuryConfiguration,
  TreasurySpendRedeemer as BlazeTreasurySpendRedeemer,
  VendorConfiguration as BlazeVendorConfiguration,
  VendorDatum as BlazeVendorDatum,
  VendorSpendRedeemer as BlazeVendorSpendRedeemer,
} from "../../src/generated-types/contracts";

import {
  multisigToData,
  payoutToData,
  scriptHashRegistryToData,
  treasuryConfigToData,
  treasurySpendRedeemerToData,
  vendorConfigToData,
  vendorDatumToData,
  vendorSpendRedeemerToData,
  type IContractsValue,
  type TMultisigScript,
} from "../contracts/data";

import metadataJson from "../../metadata.json";

function hex(bytes: any): string {
  return toHex(bytes.toBuffer ? bytes.toBuffer() : bytes);
}

/**
 * blaze encodes Plutus maps with a definite length (`a1..`), plutus-data with
 * an indefinite one (`bf..ff`). Both decode to the same `Data`, and the ledger
 * hashes whatever bytes it receives, so the difference is inert on-chain — but
 * it makes a raw byte comparison useless for anything containing a Value.
 *
 * Normalizing both sides through plutus-data's decoder removes the framing
 * difference while still catching any structural divergence (wrong
 * constructor index, wrong field order, unsorted dict keys, ...).
 */
function normalize(cborHex: string): string {
  return hex(dataToCbor(dataFromCbor(cborHex)));
}

function blazeCbor(schema: any, value: any): string {
  return Data.serialize(schema, value).toCbor().toString();
}

function expectSame(schema: any, value: any, data: BData, _label: string) {
  expect(hex(dataToCbor(data))).toBe(normalize(blazeCbor(schema, value)));
}

const KEY_A = "7f0e0f6fb80bbfada6e78876ebdf151b87d93630fd844cebd4e641de";
const KEY_B = "946a76ec4564f793d643cb13ff900f2ec578bcd521addab275af5ebb";
const KEY_C = "058a5ab0c66647dcce82d7244f80bfea41ba76c7c9ccaf86a41b00fe";
const SCRIPT_HASH = "38013a5e589a1cf88a45d442a9e1030be0cf2df1b5d502bc9896b445";
const POLICY = "ad29afeb1b359ee5088d94c4d6d50c4b81b687493c4d603594dca51e";

describe("TMultisigScript", () => {
  const cases: [string, TMultisigScript][] = [
    ["Signature", { Signature: { key_hash: KEY_A } }],
    ["Script", { Script: { script_hash: SCRIPT_HASH } }],
    ["Before", { Before: { time: 1901232000000n } }],
    ["After", { After: { time: 1906502400000n } }],
    [
      "AllOf",
      {
        AllOf: {
          scripts: [
            { Signature: { key_hash: KEY_A } },
            { Signature: { key_hash: KEY_B } },
          ],
        },
      },
    ],
    [
      "AnyOf",
      {
        AnyOf: {
          scripts: [
            { Signature: { key_hash: KEY_A } },
            { Script: { script_hash: SCRIPT_HASH } },
          ],
        },
      },
    ],
    [
      "AtLeast",
      {
        AtLeast: {
          required: 2n,
          scripts: [
            { Signature: { key_hash: KEY_A } },
            { Signature: { key_hash: KEY_B } },
            { Signature: { key_hash: KEY_C } },
          ],
        },
      },
    ],
    [
      "nested",
      {
        AllOf: {
          scripts: [
            { Signature: { key_hash: KEY_A } },
            {
              AnyOf: {
                scripts: [
                  { Signature: { key_hash: KEY_B } },
                  {
                    AtLeast: {
                      required: 1n,
                      scripts: [{ Signature: { key_hash: KEY_C } }],
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    ],
  ];

  for (const [name, msig] of cases) {
    test(name, () => {
      expectSame(BlazeMultisigScript, msig, multisigToData(msig), name);
    });
  }
});

describe("value", () => {
  const cases: [string, IContractsValue][] = [
    ["ada only", { "": { "": 1_000_000n } }],
    [
      "multi asset",
      {
        "": { "": 5_000_000n },
        [POLICY]: { "52454749535452": 1n },
      },
    ],
    ["empty", {}],
  ];

  for (const [name, value] of cases) {
    test(name, () => {
      // compared through a schema that embeds a value
      expectSame(
        BlazeTreasurySpendRedeemer,
        { Fund: { amount: value } },
        treasurySpendRedeemerToData({ Fund: { amount: value } }),
        name,
      );
    });
  }
});

describe("Payout / VendorDatum", () => {
  const payout = {
    maturation: 1901232000000n,
    value: { "": { "": 123_456_789n } },
    status: "Active" as const,
  };

  test("payout active", () => {
    expectSame(BlazePayout, payout, payoutToData(payout), "payout");
  });

  test("payout paused", () => {
    const paused = { ...payout, status: "Paused" as const };
    expectSame(BlazePayout, paused, payoutToData(paused), "paused");
  });

  test("vendor datum", () => {
    const datum = {
      vendor: {
        AllOf: {
          scripts: [
            { Signature: { key_hash: KEY_A } },
            { Script: { script_hash: SCRIPT_HASH } },
          ],
        },
      } as TMultisigScript,
      payouts: [payout, { ...payout, status: "Paused" as const }],
    };
    expectSame(BlazeVendorDatum, datum, vendorDatumToData(datum), "datum");
  });
});

describe("redeemers", () => {
  test("Reorganize", () =>
    expectSame(
      BlazeTreasurySpendRedeemer,
      "Reorganize",
      treasurySpendRedeemerToData("Reorganize"),
      "Reorganize",
    ));
  test("SweepTreasury", () =>
    expectSame(
      BlazeTreasurySpendRedeemer,
      "SweepTreasury",
      treasurySpendRedeemerToData("SweepTreasury"),
      "SweepTreasury",
    ));
  test("Disburse", () => {
    const r = { Disburse: { amount: { "": { "": 42n } } } };
    expectSame(
      BlazeTreasurySpendRedeemer,
      r,
      treasurySpendRedeemerToData(r),
      "Disburse",
    );
  });
  test("Withdraw", () =>
    expectSame(
      BlazeVendorSpendRedeemer,
      "Withdraw",
      vendorSpendRedeemerToData("Withdraw"),
      "Withdraw",
    ));
  test("Adjudicate", () => {
    const r = { Adjudicate: { statuses: ["Active", "Paused", "Active"] } };
    expectSame(
      BlazeVendorSpendRedeemer,
      r,
      vendorSpendRedeemerToData(r as any),
      "Adjudicate",
    );
  });
  test("Malformed", () =>
    expectSame(
      BlazeVendorSpendRedeemer,
      "Malformed",
      vendorSpendRedeemerToData("Malformed"),
      "Malformed",
    ));
});

describe("ScriptHashRegistry", () => {
  test("script/script", () => {
    const registry = {
      treasury: { Script: [SCRIPT_HASH] as [string] },
      vendor: { Script: [POLICY] as [string] },
    };
    expectSame(
      BlazeScriptHashRegistry,
      registry,
      scriptHashRegistryToData(registry),
      "registry",
    );
  });
});

describe("real on-disk configuration", () => {
  // The live mainnet instance, straight out of metadata.json. Anything that
  // round-trips here is what the CLI will actually apply as script parameters.
  const instances = Object.values(metadataJson as any).filter(
    (i: any) => i.scripts,
  ) as any[];

  test("at least one instance on disk", () => {
    expect(instances.length).toBeGreaterThan(0);
  });

  for (const [idx, instance] of instances.entries()) {
    test(`treasury config #${idx}`, () => {
      const config = instance.scripts.treasuryScript.config;
      expectSame(
        BlazeTreasuryConfiguration,
        config,
        treasuryConfigToData(config),
        "treasury config",
      );
    });

    test(`vendor config #${idx}`, () => {
      const config = instance.scripts.vendorScript.config;
      expectSame(
        BlazeVendorConfiguration,
        config,
        vendorConfigToData(config),
        "vendor config",
      );
    });
  }
});
