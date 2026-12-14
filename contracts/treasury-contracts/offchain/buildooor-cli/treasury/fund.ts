import {
  Address,
  CredentialType,
  Script,
  Value,
} from "@harmoniclabs/buildooor";
import { confirm, input, select } from "@inquirer/prompts";

import { voidData } from "../contracts/data";
import { allowlistScript } from "../contracts/scripts";
import { addressToContractsAddress } from "../contracts/value";
import { ETransactionEvent } from "../../src/metadata/types/events.js";
import type { IFund, IFundMilestone } from "../../src/metadata/types/fund.js";
import {
  getActualPermission,
  toMultisig,
  toPermission,
  type TPermissionMetadata,
} from "../metadata/permission";
import {
  deployTransaction,
  getAnchor,
  getConfigs,
  getContext,
  getDate,
  getOptional,
  getPermission,
  getSigners,
  getTransactionMetadata,
  isAddress,
  maybeInput,
  selectUtxo,
  transactionDialog,
  txToCborHex,
} from "../shared";
import type { CliContext } from "../tx/context";
import { fund as buildFund } from "../tx/treasury";

async function getMilestones(): Promise<{
  schedule: { date: Date; amount: Value }[];
  milestones: IFundMilestone[];
}> {
  const milestones: IFundMilestone[] = [];
  const schedule: { date: Date; amount: Value }[] = [];
  let moreMilestones = true;

  while (moreMilestones) {
    const date = await getDate("When should the milestone be completed?");
    const amount = Value.lovelaces(
      BigInt(
        await input({
          message:
            "How much ADA (in lovelace) should be released for this milestone?",
          validate: (value) =>
            parseInt(value, 10) > 0 ? true : "Amount must be a positive value.",
        }),
      ),
    );

    const meta = {
      identifier: await input({
        message: "What is the identifier for this milestone?",
        validate: (value) => (value ? true : "Identifier cannot be empty."),
      }),
      label: await maybeInput({
        message: "What is the label for this milestone? (optional)",
      }),
      description: await maybeInput({
        message: "What is the description for this milestone? (optional)",
      }),
      acceptanceCriteria: await maybeInput({
        message:
          "What are the acceptance criteria for this milestone? (optional)",
      }),
      details: await getOptional(
        "Do you want to add details for this milestone? (optional)",
        undefined,
        getAnchor,
      ),
    } as IFundMilestone;

    schedule.push({ date, amount });
    milestones.push(meta);

    moreMilestones = await select({
      message: "Do you want to add another milestone?",
      choices: [
        { name: "Yes", value: true },
        { name: "No", value: false },
      ],
    });
  }

  return { schedule, milestones };
}

async function getIdentifiers(): Promise<string[]> {
  const identifiers: string[] = [];
  for (;;) {
    const identifier = await maybeInput({
      message: "Add another identifier for this project? (optional)",
    });
    if (!identifier) return identifiers;
    identifiers.push(identifier);
  }
}

export async function fund(
  ctx: CliContext | undefined = undefined,
): Promise<void> {
  ctx ??= await getContext();
  const { configs, scripts, metadata } = await getConfigs(ctx);

  let vendorPermissions = (await getPermission(
    "Which multisig should be able to use the funds?",
  )) as TPermissionMetadata;

  let allowListScript: Script | undefined;

  if (
    await confirm({
      message: "Would you like to limit which addresses can receive funds?",
    })
  ) {
    const addresses = [];
    for (;;) {
      const nextAddress = await input({
        message: "Enter an address, empty to finish",
        validate: (s) => s === "" || isAddress(s, CredentialType.KeyHash),
      });
      if (!nextAddress) {
        if (addresses.length > 0) break;
        console.log("No addresses provided");
        continue;
      }
      addresses.push(
        addressToContractsAddress(Address.fromString(nextAddress)),
      );
    }

    // The allowlist validator is also parameterised by who may deregister its
    // stake credential; the blaze CLI never asks for this, so it is prompted
    // for here rather than left undefined.
    const deregistration = (await getPermission(
      "Who should be allowed to deregister the allowlist script's stake credential?",
    )) as TPermissionMetadata;

    allowListScript = allowlistScript({
      registry_token: configs.treasury.registry_token,
      addresses,
      deregistration: toMultisig(deregistration),
    });

    vendorPermissions = {
      allOf: {
        scripts: [
          vendorPermissions,
          { script: { scriptHash: allowListScript.hash.toString() } },
        ],
      },
    };
  }

  if (
    allowListScript &&
    (await confirm({
      message:
        "Do you want to publish the script for these addresses on-chain?",
    }))
  ) {
    await transactionDialog(
      ctx.network,
      txToCborHex(await deployTransaction(ctx, [allowListScript], true)),
      false,
      false,
    );
  }

  const vendor = toMultisig(vendorPermissions);

  const metadataBody = {
    event: ETransactionEvent.FUND,
    identifier: await input({
      message: "What is the main identifier for this project?",
    }),
    otherIdentifiers: await getIdentifiers(),
    label: await input({
      message: "What is the name of this project?",
      validate: (value) => (value ? true : "Name cannot be empty."),
    }),
    description: await maybeInput({
      message: "What is the description for this funding event? (optional)",
    }),
    vendor: {
      label: await input({
        message: "What is the name of the vendor?",
        validate: (value) => (value ? true : "Name cannot be empty."),
      }),
      details: await getOptional(
        "Do you want to add a link to details for this vendor? (optional)",
        undefined,
        getAnchor,
      ),
    },
    contract: await getOptional(
      "Do you want to add a contract for this funding event? (optional)",
      undefined,
      getAnchor,
    ),
    milestones: [],
  } as unknown as IFund;

  const { schedule, milestones } = await getMilestones();
  metadataBody.milestones = milestones;

  const txMetadata = await getTransactionMetadata(
    configs.treasury.registry_token,
    metadataBody,
  );

  const utxos = await ctx.provider.getUnspentOutputs(
    scripts.treasuryScript.scriptAddress,
  );
  const utxo = await selectUtxo(utxos);

  const fundPermissions = metadata
    ? getActualPermission(
        metadata.body.permissions.fund,
        metadata.body.permissions,
      )
    : toPermission(configs.treasury.permissions.fund);

  const signers = await getSigners(fundPermissions, vendorPermissions);

  const tx = await buildFund({
    ctx,
    configs,
    scripts,
    input: utxo,
    vendor,
    schedule,
    signers: [...signers.values()],
    metadata: txMetadata,
    additionalScripts: allowListScript
      ? [{ script: allowListScript, redeemer: voidData() }]
      : undefined,
  });

  await transactionDialog(ctx.network, txToCborHex(tx), false);
}
