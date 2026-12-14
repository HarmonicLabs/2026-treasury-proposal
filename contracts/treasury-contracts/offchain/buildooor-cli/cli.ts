#!/usr/bin/env node

import "./load-env"; // must be first: loads .env/.env.local before other modules evaluate

import { Command } from "commander";
import { DEFAULT_DISBURSE_CONFIG_FILE } from "./config/disburse-config";
import { disburse } from "./treasury/disburse";
import { fund } from "./treasury/fund";
import { publish } from "./treasury/publish";
import { withdraw as initialize } from "./treasury/withdraw";
import { pause, resume } from "./vendor/adjudicate";
import { withdraw } from "./vendor/withdraw";

const program = new Command();

program
  .name("treasury-funds-buildooor")
  .description("Treasury funds CLI tool (buildooor transaction builder)")
  .version("1.0.0");

program
  .command("publish")
  .description("Initiate/publish treasury and vendor contracts")
  .action(async () => {
    await publish();
  });

program
  .command("initialize")
  .description("Initialize treasury by withdrawing funds")
  .action(async () => {
    await initialize();
  });

program
  .command("fund")
  .description("Fund a vendor utxo from the treasury")
  .action(async () => {
    await fund();
  });

program
  .command("disburse")
  .description("Disburse funds from the treasury to an arbitrary address")
  .option(
    "-c, --config <path>",
    `read the disburse arguments from a JSON file (default: ./${DEFAULT_DISBURSE_CONFIG_FILE} if present)`,
  )
  .action(async (options: { config?: string }) => {
    await disburse(undefined, { config: options.config });
  });

program
  .command("pause")
  .description("Pause one or more payouts in a vendor contract")
  .action(async () => {
    await pause();
  });

program
  .command("resume")
  .description("Resume one or more payouts in a vendor contract")
  .action(async () => {
    await resume();
  });

program
  .command("withdraw")
  .description("Withdraw one or more payouts in a vendor contract")
  .action(async () => {
    await withdraw();
  });

program.parse(process.argv);
