/**
 * An interactive provider: instead of querying an indexer it asks the operator
 * for the chain data it needs. The blaze CLI has the same escape hatch, for
 * building transactions against a network no public indexer covers.
 *
 * Unlike the blaze version this one never asks for execution budgets —
 * buildooor evaluates scripts locally with its own CEK machine.
 */

import {
  Address,
  Data,
  dataFromCbor,
  defaultProtocolParameters,
  GenesisInfos,
  Hash32,
  ProtocolParameters,
  Script,
  ScriptType,
  TxOut,
  TxOutRef,
  UTxO,
  Value,
  type AddressStr,
  type CanResolveToUTxO,
} from "@harmoniclabs/buildooor";
import { fromHex } from "@harmoniclabs/uint8array-utils";
import { input } from "@inquirer/prompts";

import { getBurnAddress, NetworkId } from "../contracts/scripts";
import type { ITreasuryProvider } from "./types";

export interface ICustomNetwork {
  networkId: NetworkId;
  genesis: GenesisInfos;
}

export class CustomProvider implements ITreasuryProvider {
  readonly networkId: NetworkId;
  private readonly genesis: GenesisInfos;

  constructor({ networkId, genesis }: ICustomNetwork) {
    this.networkId = networkId;
    this.genesis = genesis;
  }

  async getGenesisInfos(): Promise<GenesisInfos> {
    return this.genesis;
  }

  async getProtocolParameters(): Promise<ProtocolParameters> {
    return defaultProtocolParameters;
  }

  async resolveUtxos(utxos: CanResolveToUTxO[]): Promise<UTxO[]> {
    const out: UTxO[] = [];
    for (const utxo of utxos) {
      if (typeof utxo === "object" && "resolved" in (utxo as any)) {
        out.push(utxo instanceof UTxO ? utxo : new UTxO(utxo as any));
        continue;
      }
      const ref =
        typeof utxo === "string"
          ? TxOutRef.fromString(utxo)
          : new TxOutRef(utxo as any);
      const [resolved] = await promptUtxos({
        txIn: `${ref.id.toString()}#${ref.index}`,
        count: 1,
      });
      out.push(resolved);
    }
    return out;
  }

  async resolveDatumHashes(
    hashes: Hash32[],
  ): Promise<{ hash: string; datum: Data }[]> {
    const out: { hash: string; datum: Data }[] = [];
    for (const hash of hashes) {
      const cbor = await input({
        message: `Paste the datum cbor for hash ${hash.toString()}`,
      });
      out.push({ hash: hash.toString(), datum: dataFromCbor(cbor) });
    }
    return out;
  }

  async submitTx(): Promise<string> {
    throw new Error(
      "The custom provider cannot submit; save the transaction and submit it yourself.",
    );
  }

  async signTx(): Promise<string> {
    throw new Error(
      "This CLI never signs: it builds unsigned transactions for an external signer.",
    );
  }

  async getUnspentOutputs(address: Address | AddressStr): Promise<UTxO[]> {
    return promptUtxos({ address: forceAddress(address) });
  }

  async getUnspentOutputByNFT(unit: string): Promise<UTxO> {
    const [utxo] = await promptUtxos({
      description: `hold the NFT ${unit}`,
      count: 1,
    });
    return utxo;
  }

  async resolveScriptRef(
    scriptHash: string,
    address: Address = getBurnAddress(this.networkId),
  ): Promise<UTxO | undefined> {
    const utxos = await promptUtxos({
      address,
      description: `carry a reference script with hash ${scriptHash}`,
      count: 1,
    });
    return utxos[0];
  }

  async getWithdrawableLovelace(rewardAccount: string): Promise<bigint> {
    const amount = await input({
      message: `How much lovelace is withdrawable from ${rewardAccount}?`,
      validate: (s) => /^\d+$/.test(s) || "Must be a whole number of lovelace",
    });
    return BigInt(amount);
  }

  unixToSlot(unixMs: number): number {
    const g = this.genesis;
    return (
      Number(g.startSlotNo ?? 0) +
      Math.floor(
        (unixMs - Number(g.systemStartPosixMs)) / Number(g.slotLengthMs),
      )
    );
  }

  slotToUnix(slot: number): number {
    const g = this.genesis;
    return (
      Number(g.systemStartPosixMs) +
      (slot - Number(g.startSlotNo ?? 0)) * Number(g.slotLengthMs)
    );
  }
}

function forceAddress(address: Address | AddressStr): Address {
  return typeof address === "string" ? Address.fromString(address) : address;
}

interface IPromptUtxoOpts {
  address?: Address;
  txIn?: string;
  description?: string;
  count?: number;
}

async function promptUtxos({
  address,
  txIn,
  description,
  count,
}: IPromptUtxoOpts): Promise<UTxO[]> {
  const utxos: UTxO[] = [];

  if (txIn) console.log(`We're looking for details about TxIn ${txIn}`);
  if (address) console.log(`It should be at the address ${address.toString()}`);
  if (description) console.log(`It should also ${description}`);

  if (!address) {
    address = Address.fromString(
      await input({ message: "What address does this UTxO have?" }),
    );
  }

  let remaining = count ?? Number.MAX_SAFE_INTEGER;
  while (remaining > 0) {
    remaining--;
    if (!txIn) {
      txIn = await input({
        message:
          "What is the txIn of the UTxO you're looking for; empty to stop.",
      });
      if (txIn === "") break;
    }

    const lovelace = await input({
      message: "How much Lovelace is on this UTxO? ",
      validate: (s) => /^\d+$/.test(s) || "Must be a whole number",
    });

    const units = [{ unit: "lovelace", quantity: BigInt(lovelace) }];
    for (;;) {
      const unit = await input({
        message: "If there are assets, what asset ID? (empty to stop)",
      });
      if (unit === "") break;
      const quantity = await input({
        message: `How much ${unit} is at this UTxO?`,
        validate: (s) => /^\d+$/.test(s) || "Must be a whole number",
      });
      units.push({ unit, quantity: BigInt(quantity) });
    }

    const datumCbor = await input({
      message: "Does this UTxO have an inline datum? (cbor, empty for none)",
    });
    const refScriptCbor = await input({
      message: "Does this UTxO have a reference script? (cbor, empty for none)",
    });

    const [id, index] = txIn.split("#");
    utxos.push(
      new UTxO({
        utxoRef: new TxOutRef({ id, index: Number(index) }),
        resolved: new TxOut({
          address,
          value: Value.fromUnits(units),
          datum: datumCbor ? dataFromCbor(datumCbor) : undefined,
          refScript: refScriptCbor
            ? new Script(ScriptType.PlutusV3, fromHex(refScriptCbor))
            : undefined,
        }),
      }),
    );

    txIn = undefined;
  }

  return utxos;
}
