import { checkbox, input } from "@inquirer/prompts";

import type { TPayoutStatus } from "../contracts/data";
import { ETransactionEvent } from "../../src/metadata/types/events.js";
import type {
  IAdjudicatedMilestone,
  IPause,
  IResume,
} from "../../src/metadata/types/adjudicate.js";
import { getActualPermission, toPermission } from "../metadata/permission";
import {
  getConfigs,
  getContext,
  getSigners,
  getTransactionMetadata,
  maybeInput,
  selectUtxo,
  transactionDialog,
  txToCborHex,
} from "../shared";
import type { CliContext } from "../tx/context";
import { adjudicate as buildAdjudicate, readVendorDatum } from "../tx/vendor";

async function adjudicate(pause: boolean, ctx?: CliContext): Promise<void> {
  ctx ??= await getContext();

  const now = Date.now();
  const oldStatus: TPayoutStatus = pause ? "Active" : "Paused";
  const newStatus: TPayoutStatus = pause ? "Paused" : "Active";

  const { configs, scripts, metadata } = await getConfigs(ctx);

  const utxos = await ctx.provider.getUnspentOutputs(
    scripts.vendorScript.scriptAddress,
  );
  const utxo = await selectUtxo(utxos);
  const datum = readVendorDatum(utxo);

  const statuses = datum.payouts.map((p) => p.status);

  const choices = datum.payouts.map((p, index) => ({
    name: new Date(Number(p.maturation)).toISOString(),
    value: index,
    disabled:
      p.status !== oldStatus ||
      (p.maturation < BigInt(now) && p.status === "Active"),
  }));

  const selections = await checkbox({
    message: `Select payouts to set to ${newStatus}`,
    choices,
  });

  selections.forEach((index) => {
    statuses[index] = newStatus;
  });

  const milestones: Record<string, IAdjudicatedMilestone> = {};
  for (const index of selections) {
    const identifier = await input({
      message: `Enter identifier for payout ${index + 1}`,
      validate: (value) => (value ? true : "Identifier cannot be empty."),
    });
    const reason = await input({
      message: `Enter reason for setting payout ${index + 1} to ${newStatus}`,
      validate: (value) => (value ? true : "Reason cannot be empty."),
    });
    const resolution = pause
      ? await maybeInput({
          message: `Enter resolution path for resuming payout ${index + 1} (optional)`,
        })
      : undefined;
    milestones[identifier] = { reason, resolution };
  }

  const metadataBody = {
    event: pause ? ETransactionEvent.PAUSE : ETransactionEvent.RESUME,
    milestones,
  } as IPause | IResume;

  const permission = pause
    ? metadata
      ? getActualPermission(
          metadata.body.permissions.pause,
          metadata.body.permissions,
        )
      : toPermission(configs.vendor.permissions.pause)
    : metadata
      ? getActualPermission(
          metadata.body.permissions.resume,
          metadata.body.permissions,
        )
      : toPermission(configs.vendor.permissions.resume);

  const signers = await getSigners(permission);

  const txMetadata = await getTransactionMetadata(
    configs.treasury.registry_token,
    metadataBody,
  );

  signers.add(txMetadata.txAuthor);

  const tx = await buildAdjudicate({
    ctx,
    configs,
    scripts,
    now: new Date(now),
    input: utxo,
    statuses,
    signers: [...signers],
    metadata: txMetadata,
  });

  await transactionDialog(ctx.network, txToCborHex(tx), false);
}

export async function pause(ctx?: CliContext): Promise<void> {
  await adjudicate(true, ctx);
}

export async function resume(ctx?: CliContext): Promise<void> {
  await adjudicate(false, ctx);
}
