import { confirm, input } from "@inquirer/prompts";

import { ETransactionEvent } from "../../src/metadata/types/events.js";
import type {
  IInitialize,
  IOutput,
} from "../../src/metadata/types/initialize-reorganize.js";
import {
  getConfigs,
  getContext,
  getOptional,
  getOutputs,
  getTransactionMetadata,
  maybeInput,
  transactionDialog,
  txToCborHex,
} from "../shared";
import { withdraw as buildWithdraw } from "../tx/treasury";
import type { CliContext } from "../tx/context";

export async function withdraw(
  ctx: CliContext | undefined = undefined,
): Promise<void> {
  ctx ??= await getContext();
  const { configs, scripts } = await getConfigs(ctx);

  // Preliminary question: derive everything from on-chain state + the configured
  // wallet, so no further prompts are needed. Withdraws the full reward balance
  // into a single output and uses the wallet's payment credential as the author.
  const express = await confirm({
    message:
      "Auto-derive from on-chain state? (withdraw the full reward balance into a single output, author = wallet payment credential)",
    default: true,
  });

  let amounts: bigint[];
  let outputs: Record<number, IOutput>;
  let reason: string | undefined;
  let withdrawAmount: bigint | undefined;
  let nonInteractiveMeta: { txAuthor: string; comment?: string } | undefined;

  if (express) {
    const rewardAccount = scripts.treasuryScript.rewardAccount;
    const walletAddress = process.env.WALLET_ADDRESS;
    if (!walletAddress) {
      throw new Error(
        "WALLET_ADDRESS is not set; required to derive the transaction author in express mode",
      );
    }

    const balance = await ctx.provider.getWithdrawableLovelace(
      rewardAccount.toString(),
    );
    if (balance <= 0n) {
      throw new Error(
        `Nothing to withdraw: reward account ${rewardAccount.toString()} has 0 withdrawable lovelace`,
      );
    }

    amounts = [balance];
    withdrawAmount = balance;
    outputs = {
      0: {
        identifier: `initialize-${configs.treasury.registry_token.slice(0, 8)}`,
        label: "Treasury initialization",
      } as IOutput,
    };
    reason = undefined;
    // txAuthor accepts a bech32 address; getTransactionMetadata extracts the
    // payment credential (and throws if it isn't a key-hash credential).
    nonInteractiveMeta = { txAuthor: walletAddress, comment: undefined };

    console.log(
      `Express mode: withdrawing ${balance} lovelace from ${rewardAccount.toString()} into a single output at the treasury script; author = payment credential of ${walletAddress}.`,
    );
  } else {
    ({ amounts, outputs } = await getOutputs());
    reason = await maybeInput({
      message: "Enter a reason for the withdrawal (optional)",
    });
    const withdrawAmountOpt = await getOptional(
      "Do you want to specify a withdrawal amount? (optional)",
      { message: "Enter withdrawal amount in lovelace:" },
      input,
    );
    withdrawAmount =
      withdrawAmountOpt !== undefined
        ? BigInt(parseInt(withdrawAmountOpt))
        : undefined;
  }

  const body: IInitialize = {
    event: ETransactionEvent.INITIALIZE,
    reason,
    outputs,
  };

  const metadata = await getTransactionMetadata(
    configs.treasury.registry_token,
    body,
    nonInteractiveMeta,
  );

  const tx = await buildWithdraw({
    ctx,
    configs,
    scripts,
    amounts,
    metadata,
    withdrawAmount,
  });

  await transactionDialog(ctx.network, txToCborHex(tx), false);
}
