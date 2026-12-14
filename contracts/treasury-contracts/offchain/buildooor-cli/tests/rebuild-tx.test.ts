/**
 * Decoding a serialized transaction back into build arguments, and rebuilding
 * from them.
 *
 * The live half is an idempotence check: a transaction buildooor just built is
 * already consistent, so rebuilding it must reproduce it byte for byte. Any
 * drift means a part is being decoded or reattached wrongly — a redeemer bound
 * to the wrong input, a dropped reference input, a mangled datum.
 *
 * Run with: bun test ./buildooor-cli/tests/rebuild-tx.test.ts
 */

import "../load-env";

import { describe, expect, test } from "bun:test";
import {
  Address,
  CborArray,
  CborBytes,
  CborMap,
  CborTag,
  CborUInt,
  Credential,
  CredentialType,
  dataFromCborObj,
  Script,
  StakeCredentials,
  TxOut,
  TxOutRef,
  UTxO,
  Value,
} from "@harmoniclabs/buildooor";
import { fromHex, toHex } from "@harmoniclabs/uint8array-utils";

import metadataJson from "../../metadata.json";
import { loadScripts, NetworkId } from "../contracts/scripts";
import { getActualPermission } from "../metadata/permission";
import { BlockfrostProvider } from "../providers/blockfrost";
import { CliContext } from "../tx/context";
import { disburse } from "../tx/treasury";
import {
  BODY_KEY,
  bodySet,
  bodyUInt,
  decodeMint,
  decodeOutputs,
  decodeRedeemers,
  decodeWithdrawals,
  ERedeemerTag,
  findRedeemer,
  pickChangeOutput,
  requiredSigners,
  scriptSourceFor,
  sortTxOutRefs,
  txOutRefs,
  unwrapSet,
} from "../utils/decode-tx";
import { parseTx } from "../utils/script-data-hash";

const key = process.env.BLOCKFROST_KEY;
const wallet = process.env.WALLET_ADDRESS;
const live = key && wallet ? describe : describe.skip;

const instance = Object.values(metadataJson as any).find(
  (i: any) => i.scripts && i.metadata,
) as any;

function allKeyHashes(permission: any): string[] {
  if (!permission) return [];
  if ("signature" in permission) return [permission.signature.keyHash];
  if ("allOf" in permission)
    return permission.allOf.scripts.flatMap(allKeyHashes);
  if ("anyOf" in permission)
    return permission.anyOf.scripts.flatMap(allKeyHashes);
  if ("atLeast" in permission)
    return permission.atLeast.scripts.flatMap(allKeyHashes);
  return [];
}

const KEY_A = "7f0e0f6fb80bbfada6e78876ebdf151b87d93630fd844cebd4e641de";
const WALLET_ADDR = new Address({
  network: "mainnet",
  paymentCreds: Credential.keyHash(KEY_A),
  type: "enterprise",
});
const SCRIPT_ADDR = new Address({
  network: "mainnet",
  paymentCreds: Credential.script(KEY_A),
  stakeCreds: StakeCredentials.script(KEY_A),
  type: "base",
});

describe("set unwrapping", () => {
  test("unwraps a Conway tag-258 set", () => {
    const inner = new CborArray([new CborUInt(1)]);
    expect(unwrapSet(new CborTag(258, inner))).toBe(inner);
  });

  test("accepts a bare array", () => {
    const inner = new CborArray([new CborUInt(1)]);
    expect(unwrapSet(inner)).toBe(inner);
  });

  test("undefined for anything else", () => {
    expect(unwrapSet(new CborUInt(1))).toBeUndefined();
    expect(unwrapSet(undefined)).toBeUndefined();
  });
});

describe("canonical input ordering", () => {
  test("sorts by transaction id, then index", () => {
    const refs = [
      new TxOutRef({ id: "bb".repeat(32), index: 0 }),
      new TxOutRef({ id: "aa".repeat(32), index: 5 }),
      new TxOutRef({ id: "aa".repeat(32), index: 1 }),
    ];
    expect(sortTxOutRefs(refs).map((r) => r.toString())).toEqual([
      `${"aa".repeat(32)}#1`,
      `${"aa".repeat(32)}#5`,
      `${"bb".repeat(32)}#0`,
    ]);
  });

  test("does not mutate the input array", () => {
    const refs = [
      new TxOutRef({ id: "bb".repeat(32), index: 0 }),
      new TxOutRef({ id: "aa".repeat(32), index: 0 }),
    ];
    const first = refs[0].toString();
    sortTxOutRefs(refs);
    expect(refs[0].toString()).toBe(first);
  });
});

describe("redeemer decoding", () => {
  const exUnits = new CborArray([new CborUInt(100), new CborUInt(200)]);
  const data = new CborUInt(42);

  test("list form", () => {
    const wits = new CborMap([
      {
        k: new CborUInt(5),
        v: new CborArray([
          new CborArray([new CborUInt(0), new CborUInt(3), data, exUnits]),
        ]),
      },
    ]);
    expect(decodeRedeemers(wits)).toEqual([
      { tag: ERedeemerTag.Spend, index: 3, data, memory: 100n, steps: 200n },
    ]);
  });

  test("map form", () => {
    const wits = new CborMap([
      {
        k: new CborUInt(5),
        v: new CborMap([
          {
            k: new CborArray([new CborUInt(1), new CborUInt(0)]),
            v: new CborArray([data, exUnits]),
          },
        ]),
      },
    ]);
    expect(decodeRedeemers(wits)).toEqual([
      { tag: ERedeemerTag.Mint, index: 0, data, memory: 100n, steps: 200n },
    ]);
  });

  test("no redeemers", () => {
    expect(decodeRedeemers(new CborMap([]))).toEqual([]);
  });

  test("lookup is by purpose and index together", () => {
    const redeemers = [
      { tag: ERedeemerTag.Spend, index: 0, data, memory: 1n, steps: 1n },
      { tag: ERedeemerTag.Mint, index: 0, data, memory: 2n, steps: 2n },
    ];
    expect(findRedeemer(redeemers, ERedeemerTag.Mint, 0)?.memory).toBe(2n);
    expect(findRedeemer(redeemers, ERedeemerTag.Spend, 1)).toBeUndefined();
  });
});

describe("mint and withdrawal decoding", () => {
  test("mint policies come out sorted", () => {
    const body = new CborMap([
      {
        k: new CborUInt(BODY_KEY.mint),
        v: new CborMap([
          {
            k: new CborBytes(fromHex("bb".repeat(28))),
            v: new CborMap([
              { k: new CborBytes(fromHex("01")), v: new CborUInt(1) },
            ]),
          },
          {
            k: new CborBytes(fromHex("aa".repeat(28))),
            v: new CborMap([
              { k: new CborBytes(fromHex("02")), v: new CborUInt(5) },
            ]),
          },
        ]),
      },
    ]);
    const mint = decodeMint(body);
    expect(mint.map((m) => m.policy)).toEqual([
      "aa".repeat(28),
      "bb".repeat(28),
    ]);
    expect(mint[0].assets).toEqual([{ name: "02", quantity: 5n }]);
  });

  test("withdrawals come out sorted by reward account", () => {
    const body = new CborMap([
      {
        k: new CborUInt(BODY_KEY.withdrawals),
        v: new CborMap([
          {
            k: new CborBytes(fromHex(`f1${"bb".repeat(28)}`)),
            v: new CborUInt(7),
          },
          {
            k: new CborBytes(fromHex(`f1${"aa".repeat(28)}`)),
            v: new CborUInt(0),
          },
        ]),
      },
    ]);
    expect(decodeWithdrawals(body).map((w) => w.amount)).toEqual([0n, 7n]);
  });

  test("absent fields decode to empty", () => {
    expect(decodeMint(new CborMap([]))).toEqual([]);
    expect(decodeWithdrawals(new CborMap([]))).toEqual([]);
  });
});

describe("change output selection", () => {
  const plain = (address: Address, lovelace: bigint) =>
    new TxOut({ address, value: Value.lovelaces(lovelace) });

  test("picks the last output paying the change address", () => {
    const outputs = [
      plain(WALLET_ADDR, 840_000_000_000n), // a payment that happens to go home
      plain(SCRIPT_ADDR, 1_000_000n),
      plain(WALLET_ADDR, 23_000_000n), // the actual change
    ];
    expect(pickChangeOutput(outputs, WALLET_ADDR)).toBe(2);
  });

  test("skips outputs carrying a datum", () => {
    const outputs = [
      plain(WALLET_ADDR, 5_000_000n),
      new TxOut({
        address: WALLET_ADDR,
        value: Value.lovelaces(1_000_000n),
        datum: dataFromCborObj(new CborUInt(1)),
      }),
    ];
    expect(pickChangeOutput(outputs, WALLET_ADDR)).toBe(0);
  });

  test("undefined when nothing pays the change address", () => {
    expect(
      pickChangeOutput([plain(SCRIPT_ADDR, 1n)], WALLET_ADDR),
    ).toBeUndefined();
  });
});

describe("script source lookup", () => {
  const script = new Script(
    "PlutusScriptV3" as never,
    fromHex("46010000222601"),
  );
  const hash = script.hash.toString();

  test("prefers a reference input carrying the script", () => {
    const ref = new UTxO({
      utxoRef: new TxOutRef({ id: "aa".repeat(32), index: 0 }),
      resolved: new TxOut({
        address: WALLET_ADDR,
        value: Value.lovelaces(1n),
        refScript: script,
      }),
    });
    expect(scriptSourceFor(hash, [ref], new Map(), "x")).toBe(ref);
  });

  test("falls back to an inline script", () => {
    expect(scriptSourceFor(hash, [], new Map([[hash, script]]), "x")).toBe(
      script,
    );
  });

  test("explains itself when the script is nowhere to be found", () => {
    expect(() => scriptSourceFor(hash, [], new Map(), "input x")).toThrow(
      /input x needs script .*neither attached to a reference input nor carried/s,
    );
  });
});

live("rebuilding a freshly built transaction", () => {
  test("reproduces it byte for byte", async () => {
    const configs = {
      treasury: instance.scripts.treasuryScript.config,
      vendor: instance.scripts.vendorScript.config,
    };
    const provider = new BlockfrostProvider(key!);
    const ctx = await CliContext.from(provider, wallet! as any);
    const scripts = loadScripts(
      instance.scripts.treasuryScript.network as NetworkId,
      configs.treasury,
      configs.vendor,
    );
    const utxos = await ctx.provider.getUnspentOutputs(
      scripts.treasuryScript.scriptAddress,
    );

    const original = await disburse({
      ctx,
      configs,
      scripts,
      input: utxos[0],
      recipient: Address.fromString(wallet! as any),
      amount: Value.lovelaces(1_000_000_000n),
      signers: allKeyHashes(
        getActualPermission(
          instance.metadata.body.permissions.disburse,
          instance.metadata.body.permissions,
        ),
      ),
    });

    const originalHex = toHex(original.toCborBytes());
    const parsed = parseTx(fromHex(originalHex));
    const changeAddress = Address.fromString(wallet! as any);

    // decode it back the way rebuild-tx does
    const serializedRefs = txOutRefs(bodySet(parsed.body, BODY_KEY.inputs));
    const spendRefs = sortTxOutRefs(serializedRefs);
    const refInputs = await provider.resolveUtxos(
      txOutRefs(bodySet(parsed.body, BODY_KEY.referenceInputs)),
    );
    const collateral = await provider.resolveUtxos(
      txOutRefs(bodySet(parsed.body, BODY_KEY.collateralInputs)),
    );
    const resolved = await provider.resolveUtxos(spendRefs);
    const byRef = new Map(resolved.map((u) => [u.utxoRef.toString(), u]));
    const orderedInputs = serializedRefs.map((r) => byRef.get(r.toString())!);
    const spendRedeemerByRef = new Map(
      spendRefs.flatMap((ref, i) => {
        const r = findRedeemer(
          decodeRedeemers(parsed.witnesses),
          ERedeemerTag.Spend,
          i,
        );
        return r ? [[ref.toString(), r] as const] : [];
      }),
    );

    const outputs = decodeOutputs(parsed.body);
    const changeIndex = pickChangeOutput(outputs, changeAddress);
    expect(changeIndex).toBeDefined();

    const draft = ctx
      .newTransaction()
      .setChangeAddress(changeAddress)
      .setCollateral(collateral)
      .referenceUtxos(refInputs)
      .requireSigners(requiredSigners(parsed.body));

    orderedInputs.forEach((utxo) => {
      const creds = utxo.resolved.address.paymentCreds;
      if (creds.type !== CredentialType.Script) {
        draft.addInput(utxo);
        return;
      }
      const redeemer = spendRedeemerByRef.get(utxo.utxoRef.toString())!;
      expect(redeemer).toBeDefined();
      draft.addScriptInput(
        utxo,
        dataFromCborObj(redeemer.data),
        scriptSourceFor(creds.hash.toString(), refInputs, new Map(), "input"),
      );
    });

    outputs.forEach((out, index) => {
      if (index === changeIndex) return;
      draft.payTo(out.address, out.value, out.datum as never, out.refScript);
    });

    const ttl = bodyUInt(parsed.body, BODY_KEY.invalidHereafter);
    if (ttl !== undefined) draft.validToSlot(Number(ttl));
    const start = bodyUInt(parsed.body, BODY_KEY.validityStart);
    if (start !== undefined) draft.validFromSlot(Number(start));

    const rebuilt = draft.buildSync([]);

    expect(toHex(rebuilt.toCborBytes())).toBe(originalHex);
  }, 180_000);
});
