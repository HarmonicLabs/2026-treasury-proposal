import { Address, UTxO } from "@harmoniclabs/buildooor";
import { input } from "@inquirer/prompts";

import { ETransactionEvent } from "../../src/metadata/types/events.js";
import type {
  IWithdraw,
  IWithdrawMilestone,
} from "../../src/metadata/types/withdraw.js";
import { toPermission } from "../metadata/permission";
import {
  getConfigs,
  getContext,
  getSigners,
  getTransactionMetadata,
  selectUtxos,
  transactionDialog,
  txToCborHex,
} from "../shared";
import type { CliContext } from "../tx/context";
import { tryReadVendorDatum, withdraw as buildWithdraw } from "../tx/vendor";

async function getFinishedMilestones(
  vendorInputs: UTxO[],
): Promise<Record<string, IWithdrawMilestone>> {
  const maturedPayouts = vendorInputs
    .map((utxo, index) => {
      const datum = tryReadVendorDatum(utxo);
      if (!datum) return undefined;
      return datum.payouts
        .filter(
          (p) => p.status === "Active" && Number(p.maturation) <= Date.now(),
        )
        .map((payout) => ({ index, payout }));
    })
    .flat()
    .filter((p) => p !== undefined);

  const milestones: Record<string, IWithdrawMilestone> = {};

  for (const { index, payout } of maturedPayouts) {
    const identifier = await input({
      message: `Enter the milestone identifier for milestone in vendor utxo ${index} maturing on ${new Date(Number(payout.maturation)).toLocaleString()}:`,
      default: `${index}-${payout.maturation}`,
    });
    if (!identifier) break;
    milestones[identifier] = {
      comment: await input({
        message: `Enter the description for milestone ${identifier}:`,
      }),
    } as IWithdrawMilestone;
  }

  return milestones;
}

export async function withdraw(ctx?: CliContext): Promise<void> {
  ctx ??= await getContext();
  const { configs, scripts } = await getConfigs(ctx);

  const utxos = await ctx.provider.getUnspentOutputs(
    scripts.vendorScript.scriptAddress,
  );

  const now = Date.now();

  const inputs = await selectUtxos(
    utxos.filter((u) => {
      const datum = tryReadVendorDatum(u);
      if (!datum) return false;
      return datum.payouts.some((p) => Number(p.maturation) <= now);
    }),
  );

  const destination = Address.fromString(
    await input({
      message: "Enter the destination address",
      validate: (value) => {
        if (!value) return "Destination address cannot be empty.";
        if (!value.startsWith("addr")) {
          return "Invalid address format. Please enter a valid Cardano address.";
        }
        return true;
      },
    }),
  );

  let signers = new Set<string>();
  for (const utxo of inputs) {
    const datum = tryReadVendorDatum(utxo);
    if (!datum) {
      throw new Error("Input does not have a valid datum.");
    }
    signers = signers.union(await getSigners(toPermission(datum.vendor)));
  }

  const metadataBody = {
    event: ETransactionEvent.WITHDRAW,
    milestones: await getFinishedMilestones(inputs),
  } as IWithdraw;

  const txMetadata = await getTransactionMetadata(
    configs.vendor.registry_token,
    metadataBody,
  );

  const tx = await buildWithdraw({
    ctx,
    configs,
    scripts,
    now: new Date(now),
    inputs,
    destination,
    signers: [...signers.values()],
    metadata: txMetadata,
  });

  await transactionDialog(ctx.network, txToCborHex(tx), false);
}
