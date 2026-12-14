/**
 * Script data hash recomputation.
 *
 * The load-bearing check is that recomputing the hash of a transaction
 * buildooor just built reproduces the hash buildooor itself put there — same
 * cost models, same redeemers, so any disagreement is a bug here.
 *
 * The live half is skipped without BLOCKFROST_KEY / WALLET_ADDRESS.
 *
 * Run with: bun test ./buildooor-cli/tests/script-data-hash.test.ts
 */

import "../load-env";

import { describe, expect, test } from "bun:test";
import {
  Address,
  Cbor,
  CborArray,
  CborMap,
  CborUInt,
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
  computeScriptDataHash,
  currentScriptDataHash,
  languageViewsFor,
  languagesInWitnessSet,
  parseTx,
  scriptDataPart,
  SCRIPT_DATA_HASH_KEY,
  txWithScriptDataHash,
  WITNESS_KEY,
  withScriptDataHash,
} from "../utils/script-data-hash";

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

describe("redeemer encodings", () => {
  const entry = (k: number, v: any) => ({ k: new CborUInt(k), v });

  test("list-form redeemers are found (buildooor's encoding)", () => {
    const wits = new CborMap([
      entry(WITNESS_KEY.redeemers, new CborArray([new CborUInt(1)])),
    ]);
    expect(scriptDataPart(wits, WITNESS_KEY.redeemers)).toBeDefined();
  });

  test("map-form redeemers are found (blaze's Conway encoding)", () => {
    const wits = new CborMap([
      entry(
        WITNESS_KEY.redeemers,
        new CborMap([entry(0, new CborArray([new CborUInt(1)]))]),
      ),
    ]);
    expect(scriptDataPart(wits, WITNESS_KEY.redeemers)).toBeDefined();
  });

  test("empty collections count as absent", () => {
    expect(
      scriptDataPart(
        new CborMap([entry(WITNESS_KEY.redeemers, new CborArray([]))]),
        WITNESS_KEY.redeemers,
      ),
    ).toBeUndefined();
    expect(
      scriptDataPart(
        new CborMap([entry(WITNESS_KEY.redeemers, new CborMap([]))]),
        WITNESS_KEY.redeemers,
      ),
    ).toBeUndefined();
  });

  test("no redeemers and no datums means no script data hash", () => {
    expect(
      computeScriptDataHash(new CborMap([]), new Uint8Array([1, 2, 3])),
    ).toBeUndefined();
  });

  test("the hash depends on the language views", () => {
    const wits = new CborMap([
      entry(WITNESS_KEY.redeemers, new CborArray([new CborUInt(1)])),
    ]);
    const a = computeScriptDataHash(wits, new Uint8Array([1]))!;
    const b = computeScriptDataHash(wits, new Uint8Array([2]))!;
    expect(toHex(a)).not.toBe(toHex(b));
  });
});

describe("body patching", () => {
  const body = new CborMap([
    { k: new CborUInt(0), v: new CborArray([]) },
    { k: new CborUInt(13), v: new CborArray([]) },
  ]);

  test("inserts the hash in numeric key order when absent", () => {
    const patched = withScriptDataHash(body, new Uint8Array(32).fill(7));
    const keys = patched.map.map((e) => Number((e.k as CborUInt).num));
    expect(keys).toEqual([0, SCRIPT_DATA_HASH_KEY, 13]);
  });

  test("replaces in place when present, keeping order and length", () => {
    const once = withScriptDataHash(body, new Uint8Array(32).fill(7));
    const twice = withScriptDataHash(once, new Uint8Array(32).fill(9));
    expect(twice.map.map((e) => Number((e.k as CborUInt).num))).toEqual([
      0,
      SCRIPT_DATA_HASH_KEY,
      13,
    ]);
    expect(toHex(currentScriptDataHash(twice)!.buffer)).toBe("09".repeat(32));
  });
});

live("against a freshly built transaction", () => {
  test("recomputation matches the hash buildooor itself produced", async () => {
    const configs = {
      treasury: instance.scripts.treasuryScript.config,
      vendor: instance.scripts.vendorScript.config,
    };
    const ctx = await CliContext.from(
      new BlockfrostProvider(key!),
      wallet! as any,
    );
    const scripts = loadScripts(
      instance.scripts.treasuryScript.network as NetworkId,
      configs.treasury,
      configs.vendor,
    );
    const utxos = await ctx.provider.getUnspentOutputs(
      scripts.treasuryScript.scriptAddress,
    );

    const tx = await disburse({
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

    const cborHex = toHex(tx.toCborBytes());
    const parsed = parseTx(fromHex(cborHex));

    // the parse must round-trip, or patching would disturb other fields
    expect(toHex(Cbor.encode(parsed.tx))).toBe(cborHex);

    const languages = languagesInWitnessSet(parsed.witnesses);
    const { costModels } = await ctx.provider.getProtocolParameters();
    const recomputed = computeScriptDataHash(
      parsed.witnesses,
      languageViewsFor(costModels, languages.length > 0 ? languages : ["v3"]),
    );

    expect(recomputed).toBeDefined();
    expect(toHex(recomputed!)).toBe(tx.body.scriptDataHash!.toString());
  }, 120_000);

  test("restoring a corrupted hash changes only those 32 bytes", async () => {
    const configs = {
      treasury: instance.scripts.treasuryScript.config,
      vendor: instance.scripts.vendorScript.config,
    };
    const ctx = await CliContext.from(
      new BlockfrostProvider(key!),
      wallet! as any,
    );
    const scripts = loadScripts(
      instance.scripts.treasuryScript.network as NetworkId,
      configs.treasury,
      configs.vendor,
    );
    const utxos = await ctx.provider.getUnspentOutputs(
      scripts.treasuryScript.scriptAddress,
    );
    const tx = await disburse({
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

    const good = toHex(tx.toCborBytes());

    // corrupt the hash, then put it back
    const corrupted = toHex(
      Cbor.encode(
        txWithScriptDataHash(
          parseTx(fromHex(good)),
          new Uint8Array(32).fill(0xff),
        ),
      ),
    );
    expect(corrupted).not.toBe(good);

    const parsed = parseTx(fromHex(corrupted));
    const { costModels } = await ctx.provider.getProtocolParameters();
    const restored = toHex(
      Cbor.encode(
        txWithScriptDataHash(
          parsed,
          computeScriptDataHash(
            parsed.witnesses,
            languageViewsFor(costModels, ["v3"]),
          )!,
        ),
      ),
    );

    expect(restored).toBe(good);
    expect(restored.length).toBe(corrupted.length);
  }, 120_000);
});
