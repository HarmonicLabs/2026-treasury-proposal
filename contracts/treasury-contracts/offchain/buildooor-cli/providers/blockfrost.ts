/**
 * A Blockfrost-backed `IProvider` for buildooor.
 *
 * blaze ships `@blaze-cardano/query`'s Blockfrost provider; buildooor leaves
 * providers to the caller, so this implements the interface its `TxBuilder`
 * needs, plus the few extra queries the CLI performs directly (UTxOs at an
 * address, the registry NFT, published script references, reward balances).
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
import { CborPositiveRational } from "@harmoniclabs/cbor";
import {
  costModelV1Keys,
  costModelV2Keys,
  costModelV3Keys,
} from "@harmoniclabs/cardano-costmodels-ts";
import { fromHex } from "@harmoniclabs/uint8array-utils";

import { getBurnAddress, NetworkId } from "../contracts/scripts";
import type { ITreasuryProvider } from "./types";

export type TBlockfrostNetwork = "mainnet" | "preprod" | "preview";

const BASE_URLS: Record<TBlockfrostNetwork, string> = {
  mainnet: "https://cardano-mainnet.blockfrost.io/api/v0",
  preprod: "https://cardano-preprod.blockfrost.io/api/v0",
  preview: "https://cardano-preview.blockfrost.io/api/v0",
};

/**
 * Shelley genesis for the public networks. Blockfrost's `/genesis` reports the
 * *Byron* system start, which is not the epoch the slot arithmetic is anchored
 * to on preprod/preview, so the Shelley values are pinned here instead — same
 * constants blaze uses in `SLOT_CONFIG_NETWORK`.
 */
export const GENESIS: Record<TBlockfrostNetwork, GenesisInfos> = {
  mainnet: {
    systemStartPosixMs: 1596059091000,
    slotLengthMs: 1000,
    startSlotNo: 4492800,
  },
  preprod: {
    systemStartPosixMs: 1655769600000,
    slotLengthMs: 1000,
    startSlotNo: 86400,
  },
  preview: {
    systemStartPosixMs: 1666656000000,
    slotLengthMs: 1000,
    startSlotNo: 0,
  },
};

export function networkIdOf(network: TBlockfrostNetwork): NetworkId {
  return network === "mainnet" ? NetworkId.Mainnet : NetworkId.Testnet;
}

interface IBlockfrostAmount {
  unit: string;
  quantity: string;
}

interface IBlockfrostUtxo {
  address: string;
  tx_hash: string;
  output_index: number;
  amount: IBlockfrostAmount[];
  data_hash: string | null;
  inline_datum: string | null;
  reference_script_hash: string | null;
}

export class BlockfrostProvider implements ITreasuryProvider {
  readonly network: TBlockfrostNetwork;
  readonly networkId: NetworkId;
  private readonly projectId: string;
  private readonly baseUrl: string;
  private protocolParameters?: ProtocolParameters;
  private scriptCache = new Map<string, Script>();

  constructor(projectId: string, network?: TBlockfrostNetwork) {
    this.projectId = projectId;
    this.network = network ?? inferNetwork(projectId);
    this.networkId = networkIdOf(this.network);
    this.baseUrl = BASE_URLS[this.network];
  }

  // ---------------------------------------------------------------------
  // http
  // ---------------------------------------------------------------------

  private async get<T>(path: string): Promise<T> {
    const resp = await fetch(`${this.baseUrl}${path}`, {
      headers: { project_id: this.projectId },
    });
    if (!resp.ok) {
      throw new Error(
        `Blockfrost ${path} returned ${resp.status}: ${await resp.text()}`,
      );
    }
    return (await resp.json()) as T;
  }

  /** `undefined` instead of throwing when Blockfrost reports 404. */
  private async getOptional<T>(path: string): Promise<T | undefined> {
    const resp = await fetch(`${this.baseUrl}${path}`, {
      headers: { project_id: this.projectId },
    });
    if (resp.status === 404) return undefined;
    if (!resp.ok) {
      throw new Error(
        `Blockfrost ${path} returned ${resp.status}: ${await resp.text()}`,
      );
    }
    return (await resp.json()) as T;
  }

  private async getPaged<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; ; page++) {
      const batch = await this.getOptional<T[]>(
        `${path}${sep}count=100&page=${page}`,
      );
      if (!batch || batch.length === 0) break;
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  // ---------------------------------------------------------------------
  // IProvider
  // ---------------------------------------------------------------------

  async getGenesisInfos(): Promise<GenesisInfos> {
    return GENESIS[this.network];
  }

  async getProtocolParameters(): Promise<ProtocolParameters> {
    if (this.protocolParameters) return this.protocolParameters;

    const pp = await this.get<any>("/epochs/latest/parameters");
    if (!pp.cost_models_raw) {
      throw new Error("Blockfrost returned no raw cost models");
    }

    this.protocolParameters = {
      ...defaultProtocolParameters,
      txFeePerByte: BigInt(pp.min_fee_a),
      txFeeFixed: BigInt(pp.min_fee_b),
      maxBlockBodySize: BigInt(pp.max_block_size),
      maxTxSize: BigInt(pp.max_tx_size),
      maxBlockHeaderSize: BigInt(pp.max_block_header_size),
      stakeAddressDeposit: BigInt(pp.key_deposit),
      stakePoolDeposit: BigInt(pp.pool_deposit),
      minPoolCost: BigInt(pp.min_pool_cost),
      utxoCostPerByte: BigInt(pp.coins_per_utxo_size),
      maxValueSize: BigInt(pp.max_val_size),
      collateralPercentage: BigInt(pp.collateral_percent),
      maxCollateralInputs: BigInt(pp.max_collateral_inputs),
      costModels: {
        PlutusScriptV1: namedCostModel(
          pp.cost_models_raw.PlutusV1,
          costModelV1Keys,
        ),
        PlutusScriptV2: namedCostModel(
          pp.cost_models_raw.PlutusV2,
          costModelV2Keys,
        ),
        PlutusScriptV3: namedCostModel(
          pp.cost_models_raw.PlutusV3,
          costModelV3Keys,
        ),
      },
      executionUnitPrices: {
        priceMemory: Number(pp.price_mem),
        priceSteps: Number(pp.price_step),
      },
      maxTxExecutionUnits: {
        memory: Number(pp.max_tx_ex_mem),
        steps: Number(pp.max_tx_ex_steps),
      },
      maxBlockExecutionUnits: {
        memory: Number(pp.max_block_ex_mem),
        steps: Number(pp.max_block_ex_steps),
      },
      // buildooor reads `.num`/`.den` off this when pricing reference scripts,
      // so it has to be a CborPositiveRational even though the type also
      // permits a plain number
      minfeeRefScriptCostPerByte: rational(
        pp.min_fee_ref_script_cost_per_byte ?? 15,
      ),
    };

    return this.protocolParameters!;
  }

  async resolveUtxos(utxos: CanResolveToUTxO[]): Promise<UTxO[]> {
    const resolved: UTxO[] = [];
    // group the refs by transaction so a multi-output tx costs one request
    const byTx = new Map<string, number[]>();

    for (const utxo of utxos) {
      if (typeof utxo === "object" && "resolved" in (utxo as any)) {
        resolved.push(utxo instanceof UTxO ? utxo : new UTxO(utxo as any));
        continue;
      }
      const ref =
        typeof utxo === "string"
          ? TxOutRef.fromString(utxo)
          : new TxOutRef(utxo as any);
      const id = ref.id.toString();
      byTx.set(id, [...(byTx.get(id) ?? []), ref.index]);
    }

    for (const [txHash, indices] of byTx) {
      const txUtxos = await this.get<{ outputs: IBlockfrostUtxo[] }>(
        `/txs/${txHash}/utxos`,
      );
      for (const index of indices) {
        const output = txUtxos.outputs[index];
        if (!output) {
          throw new Error(`No output ${txHash}#${index} on chain`);
        }
        resolved.push(
          await this.toUtxo({
            ...output,
            tx_hash: txHash,
            output_index: index,
          }),
        );
      }
    }

    return resolved;
  }

  async resolveDatumHashes(
    hashes: Hash32[],
  ): Promise<{ hash: string; datum: Data }[]> {
    const out: { hash: string; datum: Data }[] = [];
    for (const hash of hashes) {
      const str = hash.toString();
      const resp = await this.get<{ cbor: string }>(
        `/scripts/datum/${str}/cbor`,
      );
      out.push({ hash: str, datum: dataFromCbor(resp.cbor) });
    }
    return out;
  }

  async submitTx(txCBOR: string): Promise<string> {
    const resp = await fetch(`${this.baseUrl}/tx/submit`, {
      method: "POST",
      headers: {
        project_id: this.projectId,
        "Content-Type": "application/cbor",
      },
      body: fromHex(txCBOR),
    });
    if (!resp.ok) {
      throw new Error(
        `Blockfrost tx submission failed (${resp.status}): ${await resp.text()}`,
      );
    }
    return (await resp.json()) as string;
  }

  async signTx(): Promise<string> {
    throw new Error(
      "This CLI never signs: it builds unsigned transactions for an external signer.",
    );
  }

  // ---------------------------------------------------------------------
  // queries the CLI makes directly
  // ---------------------------------------------------------------------

  async getUnspentOutputs(address: Address | AddressStr): Promise<UTxO[]> {
    const addr = address.toString();
    const utxos = await this.getPaged<IBlockfrostUtxo>(
      `/addresses/${addr}/utxos`,
    );
    return Promise.all(utxos.map((u) => this.toUtxo({ ...u, address: addr })));
  }

  async getUnspentOutputsWithAsset(
    address: Address | AddressStr,
    unit: string,
  ): Promise<UTxO[]> {
    const addr = address.toString();
    const utxos = await this.getPaged<IBlockfrostUtxo>(
      `/addresses/${addr}/utxos/${unit}`,
    );
    return Promise.all(utxos.map((u) => this.toUtxo({ ...u, address: addr })));
  }

  /** Finds the single UTxO holding an NFT, given `policyId + assetNameHex`. */
  async getUnspentOutputByNFT(unit: string): Promise<UTxO> {
    const holders = await this.get<{ address: string; quantity: string }[]>(
      `/assets/${unit}/addresses`,
    );
    if (holders.length === 0) {
      throw new Error(`No address holds ${unit}`);
    }
    if (holders.length > 1) {
      throw new Error(
        `${unit} is held by ${holders.length} addresses; not an NFT`,
      );
    }
    const utxos = await this.getUnspentOutputsWithAsset(
      holders[0].address as AddressStr,
      unit,
    );
    if (utxos.length === 0) {
      throw new Error(`No UTxO found holding ${unit}`);
    }
    return utxos[0];
  }

  /**
   * Locates a published reference script. Scripts are deployed to the burn
   * address (see `deployTransaction`), so that is where we look — matching the
   * default blaze `resolveScriptRef` uses.
   */
  async resolveScriptRef(
    scriptHash: string,
    address: Address = getBurnAddress(this.networkId),
  ): Promise<UTxO | undefined> {
    const utxos = await this.getPaged<IBlockfrostUtxo>(
      `/addresses/${address.toString()}/utxos`,
    );
    const match = utxos.find((u) => u.reference_script_hash === scriptHash);
    if (!match) return undefined;
    return this.toUtxo({ ...match, address: address.toString() });
  }

  /** Lovelace currently withdrawable from a reward account. */
  async getWithdrawableLovelace(rewardAccount: string): Promise<bigint> {
    const account = await this.get<{ withdrawable_amount?: string }>(
      `/accounts/${rewardAccount}`,
    );
    if (account.withdrawable_amount === undefined) {
      throw new Error(
        `Blockfrost returned no withdrawable_amount for ${rewardAccount}`,
      );
    }
    return BigInt(account.withdrawable_amount);
  }

  // ---------------------------------------------------------------------
  // slot arithmetic
  // ---------------------------------------------------------------------

  unixToSlot(unixMs: number): number {
    const g = GENESIS[this.network];
    return (
      Number(g.startSlotNo) +
      Math.floor(
        (unixMs - Number(g.systemStartPosixMs)) / Number(g.slotLengthMs),
      )
    );
  }

  slotToUnix(slot: number): number {
    const g = GENESIS[this.network];
    return (
      Number(g.systemStartPosixMs) +
      (slot - Number(g.startSlotNo)) * Number(g.slotLengthMs)
    );
  }

  // ---------------------------------------------------------------------
  // conversion
  // ---------------------------------------------------------------------

  private async getScript(hash: string): Promise<Script> {
    const cached = this.scriptCache.get(hash);
    if (cached) return cached;

    const [{ type }, { cbor }] = await Promise.all([
      this.get<{ type: string }>(`/scripts/${hash}`),
      this.get<{ cbor: string }>(`/scripts/${hash}/cbor`),
    ]);
    const scriptType =
      type === "plutusV1"
        ? ScriptType.PlutusV1
        : type === "plutusV2"
          ? ScriptType.PlutusV2
          : ScriptType.PlutusV3;
    const script = new Script(scriptType, fromHex(cbor));
    if (script.hash.toString() !== hash) {
      throw new Error(
        `Blockfrost returned a script whose hash (${script.hash}) is not ${hash}`,
      );
    }
    this.scriptCache.set(hash, script);
    return script;
  }

  private async toUtxo(u: IBlockfrostUtxo): Promise<UTxO> {
    const value =
      u.amount.length === 0
        ? Value.zero
        : Value.fromUnits(
            u.amount.map(({ unit, quantity }) => ({
              unit,
              quantity: BigInt(quantity),
            })),
          );

    let datum: Data | Hash32 | undefined;
    if (u.inline_datum) {
      datum = dataFromCbor(u.inline_datum);
    } else if (u.data_hash) {
      datum = new Hash32(u.data_hash);
    }

    return new UTxO({
      utxoRef: new TxOutRef({ id: u.tx_hash, index: u.output_index }),
      resolved: new TxOut({
        address: Address.fromString(u.address),
        value,
        datum,
        refScript: u.reference_script_hash
          ? await this.getScript(u.reference_script_hash)
          : undefined,
      }),
    });
  }
}

/**
 * Turns a positional cost-model array into the named form buildooor wants.
 *
 * Two reasons not to hand the array over directly:
 *  - `TxBuilder` spreads the cost model into a fresh object before handing it
 *    to the CEK machine, which turns an array into `{0: .., 1: ..}` and then
 *    fails its own `isCostModelsV3` check;
 *  - Blockfrost's own named form uses `remainderInteger-memory-arguments-minimum`
 *    where buildooor expects `quotientInteger-memory-arguments-minimum`.
 *
 * The array is in canonical protocol order, so zipping it against buildooor's
 * key list sidesteps both.
 */
function namedCostModel<T>(
  costs: number[] | undefined,
  keys: readonly string[],
): T | undefined {
  if (!Array.isArray(costs)) return undefined;
  const entries: [string, number][] = [];
  for (let i = 0; i < Math.min(costs.length, keys.length); i++) {
    entries.push([keys[i], costs[i]]);
  }
  return Object.fromEntries(entries) as T;
}

/** Approximates a decimal as an exact rational buildooor can read. */
function rational(value: number | string): CborPositiveRational {
  const num = Number(value);
  if (Number.isInteger(num)) return new CborPositiveRational(num, 1);
  const decimals = String(num).split(".")[1]?.length ?? 0;
  const den = 10 ** decimals;
  return new CborPositiveRational(Math.round(num * den), den);
}

function inferNetwork(projectId: string): TBlockfrostNetwork {
  if (projectId.startsWith("mainnet")) return "mainnet";
  if (projectId.startsWith("preprod")) return "preprod";
  if (projectId.startsWith("preview")) return "preview";
  throw new Error(
    `Cannot infer the network from the Blockfrost project id "${projectId.slice(0, 7)}..."`,
  );
}
