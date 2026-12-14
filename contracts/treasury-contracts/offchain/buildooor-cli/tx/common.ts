/**
 * Pieces shared by the treasury and vendor transaction builders.
 */

import { Script, type Data } from "@harmoniclabs/buildooor";

import { rewardAccountFromScript } from "../contracts/scripts";
import type { CliContext } from "./context";
import type { TxDraft } from "./draft";

export interface IAdditionalScript {
  script: Script;
  redeemer: Data;
}

/**
 * Adds each additional script as a reference input plus a zero withdrawal,
 * which is how the contracts let an extra validator (e.g. the allowlist) weigh
 * in on a transaction.
 */
export async function attachAdditionalScripts(
  ctx: CliContext,
  tx: TxDraft,
  additionalScripts: IAdditionalScript[] | undefined,
): Promise<void> {
  if (!additionalScripts) return;
  for (const { script, redeemer } of additionalScripts) {
    const hash = script.hash.toString();
    const ref = await ctx.provider.resolveScriptRef(hash);
    if (!ref) {
      throw new Error(
        `Could not find one of the additional scripts provided on-chain: ${hash}. Please publish the script and try again.`,
      );
    }
    tx.referenceUtxos([ref]).withdraw(
      rewardAccountFromScript(script, ctx.network),
      0n,
      redeemer,
      ref,
    );
  }
}
