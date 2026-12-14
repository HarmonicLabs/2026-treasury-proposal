/**
 * Script construction for the buildooor CLI.
 *
 * The blaze CLI gets parameterised validators from the generated blueprint
 * classes, which lean on `applyParamsToScript` from `@blaze-cardano/uplc`.
 * Here the same job is done with `@harmoniclabs/uplc`: parse the compiled
 * program, apply each parameter as a `UPLCConst` data argument, re-serialise.
 *
 * `buildooor-cli/tests/script-parity.test.ts` checks the resulting hashes
 * against the blaze blueprint classes and against the live instance recorded
 * in metadata.json.
 */

import {
  Address,
  Application,
  Cbor,
  CborBytes,
  compileUPLC,
  Credential,
  Data,
  parseUPLC,
  Script,
  ScriptType,
  StakeCredentials,
  UPLCConst,
  UPLCProgram,
  UTxO,
} from "@harmoniclabs/buildooor";
// `@harmoniclabs/cardano-ledger-ts` ships two copies of these classes, and the
// index re-exports the `dist/eras/common` ones — but `TxWithdrawals` validates
// `rewardAccount` against the `dist/ledger` copy, so a reward account built
// from the public entry point is rejected with "invalid 'withdrawals' field".
// Both produce identical bech32; this picks the one the ledger types accept.
// (Same duplicate-tree problem as the metadata classes — see
// metadata/tx-metadata.ts.) Revisit if upstream deduplicates them.
import { StakeValidatorHash } from "@harmoniclabs/cardano-ledger-ts/dist/credentials/StakeCredentials.js";
import { StakeAddress } from "@harmoniclabs/cardano-ledger-ts/dist/ledger/StakeAddress.js";
import { fromHex } from "@harmoniclabs/uint8array-utils";

export { StakeAddress };

import plutusJson from "../../../plutus.json";
import plutusTraceJson from "../../../plutus-trace.json";
import {
  allowlistConfigToData,
  outputReferenceToData,
  treasuryConfigToData,
  vendorConfigToData,
  type IAllowlistConfig,
  type IOutputReference,
  type ITreasuryConfiguration,
  type IVendorConfiguration,
} from "./data";

/** Matches blaze's `Core.NetworkId`, so metadata.json stays interchangeable. */
export enum NetworkId {
  Testnet = 0,
  Mainnet = 1,
}

export type TNetworkName = "mainnet" | "testnet";

export function networkName(network: NetworkId): TNetworkName {
  return network === NetworkId.Mainnet ? "mainnet" : "testnet";
}

/**
 * The address blaze's `deployScript` parks reference scripts at: an enterprise
 * address over a script hash nobody holds the preimage of.
 */
const BURN_SCRIPT_HASH =
  "bbece14f554b0020fe2715d05801f4680ebd40d11a58f14740b9f2c5";

export function getBurnAddress(network: NetworkId): Address {
  return new Address({
    network: networkName(network),
    paymentCreds: Credential.script(BURN_SCRIPT_HASH),
    type: "enterprise",
  });
}

// -------------------------------------------------------------------------
// compiled code
// -------------------------------------------------------------------------

interface IBlueprintValidator {
  title: string;
  compiledCode: string;
  hash: string;
}

function compiledCode(title: string, trace: boolean): string {
  const blueprint = (trace ? plutusTraceJson : plutusJson) as {
    validators: IBlueprintValidator[];
  };
  const validator = blueprint.validators.find((v) => v.title === title);
  if (!validator) {
    throw new Error(
      `validator ${title} not found in ${trace ? "plutus-trace.json" : "plutus.json"}`,
    );
  }
  return validator.compiledCode;
}

/**
 * Applies `params` to the compiled program, the same way
 * `@blaze-cardano/uplc`'s `applyParamsToScript` does: each parameter becomes an
 * `Application` of the program body to a `data` constant, outermost-first.
 */
export function applyParamsToScript(
  codeHex: string,
  params: Data[],
): Script<ScriptType.PlutusV3> {
  const program = parseUPLC(fromHex(codeHex), "cbor");
  let body = program.body;
  for (const param of params) {
    body = new Application(body, UPLCConst.data(param));
  }
  const flat = compileUPLC(new UPLCProgram(program.version, body));
  // `Script` unwraps one layer of cbor; wrapping keeps it from mistaking raw
  // flat bytes for a cbor payload.
  return new Script(ScriptType.PlutusV3, Cbor.encode(new CborBytes(flat)));
}

export function oneshotMintScript(
  seedUtxo: IOutputReference,
  trace = false,
): Script<ScriptType.PlutusV3> {
  return applyParamsToScript(compiledCode("oneshot.oneshot.mint", trace), [
    outputReferenceToData(seedUtxo),
  ]);
}

export function treasuryScript(
  config: ITreasuryConfiguration,
  trace = false,
): Script<ScriptType.PlutusV3> {
  return applyParamsToScript(compiledCode("treasury.treasury.spend", trace), [
    treasuryConfigToData(config),
  ]);
}

export function vendorScript(
  config: IVendorConfiguration,
  trace = false,
): Script<ScriptType.PlutusV3> {
  return applyParamsToScript(compiledCode("vendor.vendor.spend", trace), [
    vendorConfigToData(config),
  ]);
}

export function allowlistScript(
  config: IAllowlistConfig,
  trace = false,
): Script<ScriptType.PlutusV3> {
  return applyParamsToScript(
    compiledCode("allowlist_vendor.allowlist_vendor.withdraw", trace),
    [allowlistConfigToData(config)],
  );
}

// -------------------------------------------------------------------------
// compiled script bundles
// -------------------------------------------------------------------------

export interface ICompiledScript<C> {
  config: C;
  script: Script<ScriptType.PlutusV3>;
  credential: Credential;
  rewardAccount: StakeAddress;
  scriptAddress: Address;
  scriptRef?: UTxO;
}

export interface ICompiledScripts {
  treasuryScript: ICompiledScript<ITreasuryConfiguration>;
  vendorScript: ICompiledScript<IVendorConfiguration>;
}

export interface IConfigs {
  treasury: ITreasuryConfiguration;
  vendor: IVendorConfiguration;
  trace?: boolean;
}

export function constructScript<C>(
  network: NetworkId,
  config: C,
  script: Script<ScriptType.PlutusV3>,
  scriptRef?: UTxO,
): ICompiledScript<C> {
  const hash = script.hash;
  if (
    scriptRef &&
    scriptRef.resolved.refScript?.hash.toString() !== hash.toString()
  ) {
    throw new Error("Script ref points to the wrong script!");
  }
  return {
    config,
    script,
    credential: Credential.script(hash),
    // the contracts use a script-payment/script-stake base address, and
    // withdraw-zero from the matching reward account
    rewardAccount: rewardAccountFromScriptHash(hash.toString(), network),
    scriptAddress: new Address({
      network: networkName(network),
      paymentCreds: Credential.script(hash),
      stakeCreds: StakeCredentials.script(hash),
      type: "base",
    }),
    scriptRef,
  };
}

export function rewardAccountFromScriptHash(
  scriptHash: string,
  network: NetworkId,
): StakeAddress {
  return new StakeAddress({
    network: networkName(network),
    credentials: new StakeValidatorHash(scriptHash),
    type: "script",
  });
}

export function rewardAccountFromScript(
  script: Script,
  network: NetworkId,
): StakeAddress {
  return rewardAccountFromScriptHash(script.hash.toString(), network);
}

export function loadTreasuryScript(
  network: NetworkId,
  config: ITreasuryConfiguration,
  trace?: boolean,
  scriptRef?: UTxO,
): ICompiledScript<ITreasuryConfiguration> {
  return constructScript(
    network,
    config,
    treasuryScript(config, trace),
    scriptRef,
  );
}

export function loadVendorScript(
  network: NetworkId,
  config: IVendorConfiguration,
  trace?: boolean,
  scriptRef?: UTxO,
): ICompiledScript<IVendorConfiguration> {
  return constructScript(
    network,
    config,
    vendorScript(config, trace),
    scriptRef,
  );
}

export function loadScripts(
  network: NetworkId,
  treasuryConfig: ITreasuryConfiguration,
  vendorConfig: IVendorConfiguration,
  trace?: boolean,
  treasuryScriptRef?: UTxO,
  vendorScriptRef?: UTxO,
): ICompiledScripts {
  return {
    treasuryScript: loadTreasuryScript(
      network,
      treasuryConfig,
      trace,
      treasuryScriptRef,
    ),
    vendorScript: loadVendorScript(
      network,
      vendorConfig,
      trace,
      vendorScriptRef,
    ),
  };
}

/**
 * Rebuilds the script bundle from the raw (already parameterised) script bytes
 * cached in metadata.json, rather than re-applying the parameters.
 */
export function constructScriptsFromBytes(
  network: NetworkId,
  treasuryConfig: ITreasuryConfiguration,
  rawTreasuryScriptHex: string,
  vendorConfig: IVendorConfiguration,
  rawVendorScriptHex: string,
  treasuryScriptRef?: UTxO,
  vendorScriptRef?: UTxO,
): ICompiledScripts {
  return {
    treasuryScript: constructScript(
      network,
      treasuryConfig,
      new Script(ScriptType.PlutusV3, fromHex(rawTreasuryScriptHex)),
      treasuryScriptRef,
    ),
    vendorScript: constructScript(
      network,
      vendorConfig,
      new Script(ScriptType.PlutusV3, fromHex(rawVendorScriptHex)),
      vendorScriptRef,
    ),
  };
}
