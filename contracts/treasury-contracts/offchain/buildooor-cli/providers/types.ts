/**
 * The provider surface the CLI depends on: buildooor's `IProvider` (what its
 * `TxBuilder` needs) plus the handful of queries the commands make directly.
 */

import type {
  Address,
  AddressStr,
  IProvider,
  UTxO,
} from "@harmoniclabs/buildooor";

import type { NetworkId } from "../contracts/scripts";

export interface ITreasuryProvider extends IProvider {
  readonly networkId: NetworkId;

  getUnspentOutputs(address: Address | AddressStr): Promise<UTxO[]>;
  getUnspentOutputByNFT(unit: string): Promise<UTxO>;
  resolveScriptRef(
    scriptHash: string,
    address?: Address,
  ): Promise<UTxO | undefined>;
  getWithdrawableLovelace(rewardAccount: string): Promise<bigint>;

  /** unix milliseconds -> absolute slot */
  unixToSlot(unixMs: number): number;
  /** absolute slot -> unix milliseconds */
  slotToUnix(slot: number): number;
}
