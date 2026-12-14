/**
 * Vendor transaction builders, ported from `src/vendor/*` onto buildooor.
 */

import {
  Address,
  Hash32,
  Tx,
  UTxO,
  Value,
  type Data,
} from "@harmoniclabs/buildooor";

import {
  vendorDatumFromData,
  vendorDatumToData,
  vendorSpendRedeemerToData,
  type IVendorDatum,
  type TPayoutStatus,
} from "../contracts/data";
import type { ICompiledScripts, IConfigs } from "../contracts/scripts";
import { contractsValueToCoreValue } from "../contracts/value";
import {
  METADATA_LABEL,
  toTxMetadatum,
  type ITransactionMetadata,
} from "../metadata/tx-metadata";
import { attachAdditionalScripts, type IAdditionalScript } from "./common";
import type { CliContext } from "./context";

/** Reads the inline `VendorDatum` off a vendor UTxO. */
export function readVendorDatum(utxo: UTxO): IVendorDatum {
  const datum = utxo.resolved.datum;
  if (!datum) {
    throw new Error("Input does not have a valid datum.");
  }
  if (datum instanceof Hash32) {
    throw new Error(
      "Input carries a datum hash rather than an inline datum; cannot read the vendor datum.",
    );
  }
  return vendorDatumFromData(datum as Data);
}

/** `undefined` when the UTxO has no inline datum, instead of throwing. */
export function tryReadVendorDatum(utxo: UTxO): IVendorDatum | undefined {
  try {
    return readVendorDatum(utxo);
  } catch {
    return undefined;
  }
}

// -------------------------------------------------------------------------
// adjudicate (pause / resume)
// -------------------------------------------------------------------------

export interface IAdjudicateArgs {
  ctx: CliContext;
  configs: IConfigs;
  scripts: ICompiledScripts;
  input: UTxO;
  now: Date;
  statuses: TPayoutStatus[];
  signers: string[];
  additionalScripts?: IAdditionalScript[];
  metadata?: ITransactionMetadata<any>;
  validFromSlot?: number;
  validUntilSlot?: number;
}

export async function adjudicate({
  ctx,
  configs,
  scripts,
  input,
  now,
  statuses,
  signers,
  additionalScripts,
  metadata,
  validFromSlot,
  validUntilSlot,
}: IAdjudicateArgs): Promise<Tx> {
  const registryInput = await ctx.registryInput(configs);
  const vendorRef = await ctx.scriptRef(scripts.vendorScript);

  const tx = ctx.newTransaction();
  tx.referenceUtxos([registryInput, vendorRef]).addScriptInput(
    input,
    vendorSpendRedeemerToData({ Adjudicate: { statuses } }),
    vendorRef ?? scripts.vendorScript.script,
  );

  if (validFromSlot) {
    tx.validFromSlot(validFromSlot);
  } else {
    tx.validFromSlot(ctx.provider.unixToSlot(now.valueOf()));
  }

  if (validUntilSlot) {
    tx.validToSlot(validUntilSlot);
  } else {
    const thirtySixHours = 36 * 60 * 60 * 1000;
    tx.validToSlot(
      ctx.provider.unixToSlot(now.valueOf() + thirtySixHours - 1000),
    );
  }

  await attachAdditionalScripts(ctx, tx, additionalScripts);

  if (metadata) {
    tx.setMetadata(METADATA_LABEL, toTxMetadatum(metadata));
  }
  tx.requireSigners(signers);

  const oldDatum = readVendorDatum(input);
  if (statuses.length !== oldDatum.payouts.length) {
    throw new Error("not enough statuses");
  }
  const newDatum: IVendorDatum = {
    vendor: oldDatum.vendor,
    payouts: oldDatum.payouts.map((p, idx) => ({
      maturation: p.maturation,
      value: p.value,
      status: statuses[idx],
    })),
  };

  tx.payTo(
    scripts.vendorScript.scriptAddress,
    input.resolved.value,
    vendorDatumToData(newDatum),
  );

  return tx.build();
}

// -------------------------------------------------------------------------
// withdraw matured payouts
// -------------------------------------------------------------------------

export interface IVendorWithdrawArgs {
  ctx: CliContext;
  configs: IConfigs;
  scripts: ICompiledScripts;
  now: Date;
  inputs: UTxO[];
  destination?: Address;
  destinations?: { address: Address; amount: Value }[];
  signers: string[];
  additionalScripts?: IAdditionalScript[];
  metadata?: ITransactionMetadata<any>;
}

export async function withdraw({
  ctx,
  configs,
  scripts,
  now,
  inputs,
  destination,
  destinations,
  signers,
  additionalScripts,
  metadata,
}: IVendorWithdrawArgs): Promise<Tx> {
  const { scriptAddress } = scripts.vendorScript;
  const registryInput = await ctx.registryInput(configs);
  const vendorRef = await ctx.scriptRef(scripts.vendorScript);

  const tx = ctx.newTransaction();
  tx.referenceUtxos([registryInput, vendorRef]).validFromSlot(
    ctx.provider.unixToSlot(now.valueOf()),
  );

  await attachAdditionalScripts(ctx, tx, additionalScripts);

  if (metadata) {
    tx.setMetadata(METADATA_LABEL, toTxMetadatum(metadata));
  }
  tx.requireSigners(signers);

  let totalValue = Value.zero;
  let paidOut = false;

  for (const input of inputs) {
    tx.addScriptInput(
      input,
      vendorSpendRedeemerToData("Withdraw"),
      vendorRef ?? scripts.vendorScript.script,
    );

    const datum = tryReadVendorDatum(input);
    if (datum === undefined) continue;

    const newDatum: IVendorDatum = { vendor: datum.vendor, payouts: [] };
    let thisValue = Value.zero;
    for (const payout of datum.payouts) {
      if (
        payout.status === "Active" &&
        payout.maturation < BigInt(now.valueOf())
      ) {
        thisValue = Value.add(
          thisValue,
          contractsValueToCoreValue(payout.value),
        );
      } else {
        newDatum.payouts.push(payout);
      }
    }
    const remainder = Value.sub(input.resolved.value, thisValue);
    if (newDatum.payouts.length > 0 || !Value.isZero(remainder)) {
      tx.payTo(scriptAddress, remainder, vendorDatumToData(newDatum));
      paidOut = true;
    }
    totalValue = Value.add(totalValue, thisValue);
  }

  if (destination) {
    tx.payTo(destination, totalValue);
  } else if (destinations) {
    for (const { address, amount } of destinations) {
      tx.payTo(address, amount);
    }
  } else if (!paidOut) {
    for (const input of inputs) {
      tx.payTo(
        input.resolved.address,
        input.resolved.value,
        input.resolved.datum as Data | undefined,
      );
    }
  }

  return tx.build();
}
