import {
  Address,
  CredentialType,
  dataFromCbor,
  Value,
} from "@harmoniclabs/buildooor";
import { input } from "@inquirer/prompts";

import {
  DEFAULT_DISBURSE_CONFIG_FILE,
  readDisburseConfig,
  type IDisburseConfig,
} from "../config/disburse-config";
import { getActualPermission, toPermission } from "../metadata/permission";
import { resolveFromProjectRoot } from "../paths";
import {
  getConfigs,
  getConfigsForInstance,
  getContext,
  getSigners,
  isAddress,
  selectUtxo,
  transactionDialog,
  txToCborHex,
} from "../shared";
import type { CliContext } from "../tx/context";
import { disburse as buildDisburse } from "../tx/treasury";

export interface IDisburseOptions {
  /** Path to a disburse config; defaults to ./disburse-config.json. */
  config?: string;
}

export async function disburse(
  ctx: CliContext | undefined = undefined,
  options: IDisburseOptions = {},
): Promise<void> {
  ctx ??= await getContext();

  // An explicitly named config must exist; the default one is optional, and
  // its absence just means "ask me everything", as before.
  const config = await readDisburseConfig(
    // an explicit --config is relative to the cwd, as a path argument should
    // be; the default one sits next to metadata.json at the project root
    options.config ?? resolveFromProjectRoot(DEFAULT_DISBURSE_CONFIG_FILE),
    { required: options.config !== undefined },
    ctx.network,
  );
  if (config) {
    console.log(`Using disburse config ${config.source}`);
  }

  const { configs, scripts, metadata } = config?.instance
    ? await getConfigsForInstance(ctx, config.instance)
    : await getConfigs(ctx);

  const input_ = await resolveInput(ctx, scripts, config);

  const { recipient, amount } = config
    ? { recipient: config.recipient, amount: config.amount }
    : await promptDestination();

  console.log(
    `Disbursing ${amount.lovelaces.toString()} lovelace to ${recipient.toString()}`,
  );

  // Disburse requires the `disburse` permission signers (HLabs + a board member
  // for this instance). Without an explicit list, getSigners walks the
  // permission tree and asks which branch is signing.
  const disbursePermissions = metadata
    ? getActualPermission(
        metadata.body.permissions.disburse,
        metadata.body.permissions,
      )
    : toPermission(configs.treasury.permissions.disburse);
  const signers = config?.signers ?? [
    ...(await getSigners(disbursePermissions)).values(),
  ];

  const tx = await buildDisburse({
    ctx,
    configs,
    scripts,
    input: input_,
    recipient,
    amount,
    signers,
    after: config?.after ?? false,
    datum: config?.datumCbor ? dataFromCbor(config.datumCbor) : undefined,
  });

  await transactionDialog(ctx.network, txToCborHex(tx), false);
}

/**
 * The treasury UTxO to spend: the one named in the config, else the only one
 * at the script address, else whichever the operator picks.
 */
async function resolveInput(
  ctx: CliContext,
  scripts: Awaited<ReturnType<typeof getConfigs>>["scripts"],
  config: IDisburseConfig | undefined,
) {
  const treasuryScriptAddress = scripts.treasuryScript.scriptAddress;
  const utxos = await ctx.provider.getUnspentOutputs(treasuryScriptAddress);
  if (utxos.length === 0) {
    throw new Error(
      `No UTxOs at the treasury script address ${treasuryScriptAddress.toString()} (wrong instance, or wrong network?)`,
    );
  }

  if (config?.input) {
    const { txId, index } = config.input;
    const match = utxos.find(
      (u) => u.utxoRef.id.toString() === txId && u.utxoRef.index === index,
    );
    if (!match) {
      throw new Error(
        `${config.source}: \`input\` ${txId}#${index} is not among the UTxOs at ${treasuryScriptAddress.toString()}`,
      );
    }
    return match;
  }

  if (utxos.length === 1) {
    console.log(
      `Spending the only treasury UTxO: ${utxos[0].utxoRef.id.toString()}#${utxos[0].utxoRef.index} (${utxos[0].resolved.value.lovelaces.toString()} lovelace)`,
    );
    return utxos[0];
  }

  if (config) {
    throw new Error(
      `${config.source}: ${utxos.length} UTxOs at the treasury script; add an \`input\` field to say which one to spend`,
    );
  }

  return await selectUtxo(utxos);
}

async function promptDestination(): Promise<{
  recipient: Address;
  amount: Value;
}> {
  const recipient = Address.fromString(
    await input({
      message: "Enter the recipient bech32 address",
      validate: (s) => isAddress(s, CredentialType.KeyHash),
    }),
  );
  const amount = Value.lovelaces(
    BigInt(
      await input({
        message: "How much ADA (in lovelace) should be disbursed?",
        validate: (value) => {
          const parsed = BigInt(value || "0");
          return parsed > 0n ? true : "Amount must be a positive value.";
        },
      }),
    ),
  );
  return { recipient, amount };
}
