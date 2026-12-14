import { Address, Credential, Value } from "@harmoniclabs/buildooor";
import { input, select } from "@inquirer/prompts";

import {
  scriptHashRegistryToData,
  voidData,
  type IOutputReference,
} from "../contracts/data";
import { networkName, oneshotMintScript } from "../contracts/scripts";
import {
  deployTransaction,
  getConfigs,
  getContext,
  transactionDialog,
  txToCborHex,
} from "../shared";
import { METADATA_LABEL, toTxMetadatum } from "../metadata/tx-metadata";
import { REGISTRY_ASSET_NAME } from "../tx/context";

export async function publish(): Promise<void> {
  const ctx = await getContext();
  const { scripts, metadata } = await getConfigs(ctx);

  let seedUtxo: IOutputReference | undefined = metadata?.body.seedUtxo;
  if (!seedUtxo) {
    const utxo = await input({
      message:
        "Enter the transaction output (txId#idx) that was used to bootstrap the instance: ",
      validate: (value) =>
        /[0-9A-Fa-f]{64}#[0-9]+/.test(value) ||
        "Should be in the format txId#idx",
    });
    const [txId, outputIndex] = utxo.split("#");
    seedUtxo = { transaction_id: txId, output_index: BigInt(outputIndex) };
  }

  const oneshotScript = oneshotMintScript(seedUtxo);
  const policyId = oneshotScript.hash.toString();

  console.log(`Registry token policy ID: ${policyId}`);
  console.log(
    `Treasury script policy ID: ${scripts.treasuryScript.script.hash.toString()}`,
  );
  console.log(
    `Vendor script policy ID: ${scripts.vendorScript.script.hash.toString()}`,
  );

  for (;;) {
    const choice = await select({
      message: "What would you like to do next?",
      choices: [
        {
          name: "Create registry transaction",
          value: "registry",
          disabled: !metadata,
        },
        {
          name: "Create publish treasury script reference transaction",
          value: "treasury-publish",
        },
        {
          name: "Create publish vendor script reference transaction",
          value: "vendor-publish",
        },
        { name: "Exit", value: "exit" },
      ],
    });

    switch (choice) {
      case "registry": {
        console.log("Creating transaction to publish the script registry...");

        const registryDatum = scriptHashRegistryToData({
          treasury: { Script: [scripts.treasuryScript.script.hash.toString()] },
          vendor: { Script: [scripts.vendorScript.script.hash.toString()] },
        });

        const oneshotAddress = new Address({
          network: networkName(ctx.network),
          paymentCreds: Credential.script(policyId),
          type: "enterprise",
        });

        const [bootstrapUtxo] = await ctx.provider.resolveUtxos([
          `${seedUtxo.transaction_id}#${seedUtxo.output_index}` as `${string}#${number}`,
        ]);

        const registryNft = Value.singleAsset(
          policyId,
          Buffer.from(REGISTRY_ASSET_NAME, "hex"),
          1n,
        );

        const tx = ctx.newTransaction();
        // the NFT alone carries no ada, so top the output up to its min-utxo
        const nftOutputValue = Value.add(
          registryNft,
          Value.lovelaces(
            tx.minimumLovelacesFor({
              address: oneshotAddress,
              value: registryNft,
              datum: registryDatum,
            }),
          ),
        );

        tx.addInput(bootstrapUtxo)
          .mint(
            {
              policy: policyId,
              assets: [{ name: REGISTRY_ASSET_NAME, quantity: 1n }],
            },
            oneshotScript,
            voidData(),
          )
          .payTo(oneshotAddress, nftOutputValue, registryDatum)
          .setMetadata(METADATA_LABEL, toTxMetadatum(metadata!))
          .requireSigner(metadata!.txAuthor);

        await transactionDialog(
          ctx.network,
          txToCborHex(await tx.build()),
          false,
        );
        break;
      }

      case "treasury-publish":
      case "vendor-publish": {
        const script =
          choice === "treasury-publish"
            ? scripts.treasuryScript.script
            : scripts.vendorScript.script;
        const register = await select({
          message: "Register the script hash?",
          choices: [
            { name: "Yes", value: true },
            { name: "No", value: false },
          ],
        });
        await transactionDialog(
          ctx.network,
          txToCborHex(await deployTransaction(ctx, [script], register)),
          false,
        );
        break;
      }

      case "exit":
        console.log("Exiting...");
        return;

      default:
        console.log("Invalid choice");
        return;
    }
  }
}
