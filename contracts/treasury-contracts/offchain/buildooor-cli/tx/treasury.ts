/**
 * Treasury transaction builders, ported from `src/treasury/*` onto buildooor.
 */

import { Address, Tx, UTxO, Value, type Data } from "@harmoniclabs/buildooor";

import {
  treasurySpendRedeemerToData,
  vendorDatumToData,
  voidData,
  type IVendorDatum,
  type TMultisigScript,
} from "../contracts/data";
import type { ICompiledScripts, IConfigs } from "../contracts/scripts";
import { coreValueToContractsValue } from "../contracts/value";
import {
  METADATA_LABEL,
  toTxMetadatum,
  type ITransactionMetadata,
} from "../metadata/tx-metadata";
import { attachAdditionalScripts, type IAdditionalScript } from "./common";
import type { CliContext } from "./context";

export type { IAdditionalScript };

// -------------------------------------------------------------------------
// initialize / withdraw from the Cardano treasury
// -------------------------------------------------------------------------

export interface IWithdrawArgs {
  ctx: CliContext;
  configs: IConfigs;
  scripts: ICompiledScripts;
  amounts: bigint[];
  metadata?: ITransactionMetadata<any>;
  withdrawAmount?: bigint;
}

export async function withdraw({
  ctx,
  configs,
  scripts,
  amounts,
  metadata,
  withdrawAmount,
}: IWithdrawArgs): Promise<Tx> {
  const { rewardAccount, scriptAddress } = scripts.treasuryScript;

  const registryInput = await ctx.registryInput(configs);
  const refInput = await ctx.scriptRef(scripts.treasuryScript);
  if (!refInput) {
    throw new Error("Could not find treasury script reference on-chain");
  }

  const total = amounts.reduce((acc, val) => acc + val, 0n);

  const tx = ctx.newTransaction();
  tx.referenceUtxos([refInput, registryInput]).withdraw(
    rewardAccount,
    withdrawAmount !== undefined ? withdrawAmount : total,
    voidData(),
    refInput,
  );

  if (metadata) {
    if (amounts.length !== Object.keys(metadata.body.outputs).length) {
      throw new Error(
        "Number of amounts must match number of outputs in metadata",
      );
    }
    tx.setMetadata(METADATA_LABEL, toTxMetadatum(metadata)).requireSigner(
      metadata.txAuthor,
    );
  }

  for (const amount of amounts) {
    tx.payTo(scriptAddress, amount, voidData());
  }

  return tx.build();
}

// -------------------------------------------------------------------------
// fund a vendor
// -------------------------------------------------------------------------

export interface IFundArgs {
  ctx: CliContext;
  configs: IConfigs;
  scripts: ICompiledScripts;
  input: UTxO;
  vendor: TMultisigScript;
  schedule: { date: Date; amount: Value }[];
  signers: string[];
  additionalScripts?: IAdditionalScript[];
  metadata?: ITransactionMetadata<any>;
  validFromSlot?: number;
  validUntilSlot?: number;
}

export async function fund({
  ctx,
  configs,
  scripts,
  input,
  vendor,
  schedule,
  signers,
  additionalScripts,
  metadata,
  validFromSlot,
  validUntilSlot,
}: IFundArgs): Promise<Tx> {
  const registryInput = await ctx.registryInput(configs);
  const tx = ctx.newTransaction();
  tx.referenceUtxos([registryInput]);

  if (validFromSlot) tx.validFromSlot(validFromSlot);
  if (validUntilSlot) {
    tx.validToSlot(validUntilSlot);
  } else {
    const start = validFromSlot
      ? ctx.provider.slotToUnix(validFromSlot)
      : Date.now();
    tx.validToSlot(
      ctx.horizonCappedSlot(Number(configs.treasury.expiration), start),
    );
  }

  await attachAdditionalScripts(ctx, tx, additionalScripts);

  const treasuryRef = await ctx.scriptRef(scripts.treasuryScript);
  if (treasuryRef) tx.referenceUtxos([treasuryRef]);

  if (metadata) {
    tx.setMetadata(METADATA_LABEL, toTxMetadatum(metadata));
  }
  tx.requireSigners(signers);

  const totalPayout = schedule.reduce(
    (acc, s) => Value.add(acc, s.amount),
    Value.zero,
  );

  tx.addScriptInput(
    input,
    treasurySpendRedeemerToData({
      Fund: { amount: coreValueToContractsValue(totalPayout) },
    }),
    treasuryRef ?? scripts.treasuryScript.script,
  );

  const datum: IVendorDatum = {
    vendor,
    payouts: schedule.map((s) => ({
      maturation: BigInt(s.date.valueOf()),
      value: coreValueToContractsValue(s.amount),
      status: "Active",
    })),
  };

  tx.payTo(
    scripts.vendorScript.scriptAddress,
    totalPayout,
    vendorDatumToData(datum),
  );

  const remainder = Value.sub(input.resolved.value, totalPayout);
  if (!Value.isZero(remainder)) {
    tx.payTo(scripts.treasuryScript.scriptAddress, remainder, voidData());
  }

  return tx.build();
}

// -------------------------------------------------------------------------
// disburse to an arbitrary address
// -------------------------------------------------------------------------

export interface IDisburseArgs {
  ctx: CliContext;
  configs: IConfigs;
  scripts: ICompiledScripts;
  input: UTxO;
  recipient: Address;
  amount: Value;
  datum?: Data;
  signers: string[];
  additionalScripts?: IAdditionalScript[];
  after?: boolean;
}

export async function disburse({
  ctx,
  configs,
  scripts,
  input,
  recipient,
  amount,
  datum,
  signers,
  additionalScripts,
  after = false,
}: IDisburseArgs): Promise<Tx> {
  const registryInput = await ctx.registryInput(configs);
  const refInput = await ctx.scriptRef(scripts.treasuryScript);
  if (!refInput) {
    throw new Error("Could not find treasury script reference on-chain");
  }

  const tx = ctx.newTransaction();
  tx.referenceUtxos([registryInput, refInput]);

  await attachAdditionalScripts(ctx, tx, additionalScripts);

  // `expiration` is a unix millisecond timestamp (a string when loaded from
  // metadata.json).
  const expirationUnix = Number(configs.treasury.expiration);
  if (after) {
    // Post-expiration disbursement: valid only after the expiration.
    tx.validFromSlot(ctx.provider.unixToSlot(expirationUnix) + 1);
  } else {
    // Before expiration: the upper bound must stay before the expiration
    // (required by disburse.logic) and within the era horizon.
    tx.validToSlot(ctx.horizonCappedSlot(expirationUnix));
  }

  tx.requireSigners(signers);

  tx.addScriptInput(
    input,
    treasurySpendRedeemerToData({
      Disburse: { amount: coreValueToContractsValue(amount) },
    }),
    refInput,
  );

  tx.payTo(recipient, amount, datum);

  const remainder = Value.sub(input.resolved.value, amount);
  if (!Value.isZero(remainder)) {
    tx.payTo(scripts.treasuryScript.scriptAddress, remainder, voidData());
  }

  return tx.build();
}
