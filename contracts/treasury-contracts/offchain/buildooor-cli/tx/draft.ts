/**
 * A thin, chainable wrapper over buildooor's low-level `ITxBuildArgs`.
 *
 * `TxBuilderRunner` would be the ergonomic choice, but as of buildooor 0.2.9
 * its `_pushInput` rejects a reference-script UTxO for a script input:
 *
 * ```js
 * if (!isIUTxO(script_or_ref) || !(script_or_ref instanceof Script)) { // always true
 *   script_or_ref = _tryGetRefScript(hash) ?? _tryGetScript(hash);
 *   if (!!isIUTxO(script_or_ref) || !(script_or_ref instanceof Script)) throw ...
 * }
 * ```
 *
 * Nothing is both an `IUTxO` and a `Script`, so the outer test always passes,
 * and the inner one throws for exactly the ref-script case it is meant to
 * accept. Every treasury/vendor spend uses a published reference script, so
 * the runner is unusable here.
 *
 * Instead this assembles `ITxBuildArgs` and calls `TxBuilder.buildSync`, which
 * is where the work actually happens — `TxBuilder.build` is only
 * `async () => this.buildSync(...)`, kept "for forward compability" with a
 * possible future `Worker`-based implementation.
 */

import {
  Address,
  Hash28,
  Script,
  Tx,
  TxOut,
  UTxO,
  Value,
  type Data,
  type ITxBuildArgs,
  type ITxBuildCert,
  type ITxBuildInput,
  type ITxBuildMint,
  type ITxBuildOutput,
  type ITxBuildWithdrawal,
  type IValuePolicyEntry,
} from "@harmoniclabs/buildooor";

// same duplicate-module-tree problem as the reward account and the metadata
// classes: `TxBody` validates certificates with `isCertificate` from the
// `dist/ledger` tree, which rejects the index's `CertStakeRegistration` with
// "invalid 'certs' field". See the note in contracts/scripts.ts.
import { Credential } from "@harmoniclabs/cardano-ledger-ts/dist/credentials/Credential.js";
import { CertStakeRegistration } from "@harmoniclabs/cardano-ledger-ts/dist/ledger/certs/CertStakeRegistration.js";

import type { StakeAddress } from "../contracts/scripts";

// see the note in metadata/tx-metadata.ts: these must come from the same
// module tree as the `AuxiliaryData` that `TxBuilder.build` constructs
import { TxMetadata, type TxMetadatum } from "../metadata/tx-metadata";
import type { CliContext } from "./context";

export class TxDraft {
  private readonly ctx: CliContext;
  private readonly inputs: ITxBuildInput[] = [];
  private readonly outputs: ITxBuildOutput[] = [];
  private readonly refInputs: UTxO[] = [];
  private readonly requiredSigners: Hash28[] = [];
  private readonly withdrawals: ITxBuildWithdrawal[] = [];
  private readonly mints: ITxBuildMint[] = [];
  private readonly certificates: ITxBuildCert[] = [];
  private metadata?: TxMetadata;
  private invalidBefore?: number;
  private invalidAfter?: number;
  private collaterals?: UTxO[];
  private changeAddress?: Address;

  constructor(ctx: CliContext) {
    this.ctx = ctx;
  }

  /** A plain (non-script) input, e.g. wallet funding. */
  addInput(utxo: UTxO): this {
    this.inputs.push({ utxo });
    return this;
  }

  addInputs(utxos: UTxO[]): this {
    for (const utxo of utxos) this.addInput(utxo);
    return this;
  }

  /**
   * A script input. `source` is either the UTxO carrying the reference script
   * or the script itself, to be included in the witness set.
   */
  addScriptInput(utxo: UTxO, redeemer: Data, source: UTxO | Script): this {
    this.inputs.push(
      source instanceof Script
        ? { utxo, inputScript: { script: source, redeemer, datum: "inline" } }
        : {
            utxo,
            referenceScript: { refUtxo: source, redeemer, datum: "inline" },
          },
    );
    return this;
  }

  /** Reference inputs read by the scripts but not spent. */
  referenceUtxos(utxos: (UTxO | undefined)[]): this {
    for (const utxo of utxos) {
      if (!utxo) continue;
      if (
        this.refInputs.some(
          (r) => r.utxoRef.toString() === utxo.utxoRef.toString(),
        )
      ) {
        continue;
      }
      this.refInputs.push(utxo);
    }
    return this;
  }

  payTo(
    address: Address,
    value: Value | bigint,
    datum?: Data,
    refScript?: Script,
  ): this {
    this.outputs.push({
      address,
      value: typeof value === "bigint" ? Value.lovelaces(value) : value,
      datum,
      refScript,
    });
    return this;
  }

  /** Withdraw-zero (or more) against a script-controlled reward account. */
  withdraw(
    rewardAccount: StakeAddress,
    amount: bigint,
    redeemer: Data,
    source: UTxO | Script,
  ): this {
    this.withdrawals.push({
      withdrawal: { rewardAccount, amount },
      script:
        source instanceof Script
          ? { inline: source, redeemer }
          : { ref: source, redeemer },
    });
    return this;
  }

  mint(value: IValuePolicyEntry, script: Script, redeemer: Data): this {
    this.mints.push({ value, script: { inline: script, redeemer } });
    return this;
  }

  /** Registers a script's stake credential (needed before withdraw-zero). */
  registerStake(scriptHash: string): this {
    this.certificates.push({
      cert: new CertStakeRegistration({
        stakeCredential: Credential.script(scriptHash),
      }),
    });
    return this;
  }

  /**
   * The minimum lovelace an output must carry, given what is attached to it.
   * Used when parking reference scripts, which dominate the output size.
   */
  minimumLovelacesFor(out: {
    address: Address;
    value?: Value;
    datum?: Data;
    refScript?: Script;
  }): bigint {
    return this.ctx.txBuilder.getMinimumOutputLovelaces(
      new TxOut({
        address: out.address,
        value: out.value ?? Value.lovelaces(1_000_000n),
        datum: out.datum,
        refScript: out.refScript,
      }),
    );
  }

  requireSigner(keyHash: string): this {
    const hash = new Hash28(keyHash);
    if (!this.requiredSigners.some((h) => h.toString() === hash.toString())) {
      this.requiredSigners.push(hash);
    }
    return this;
  }

  requireSigners(keyHashes: string[]): this {
    for (const hash of keyHashes) this.requireSigner(hash);
    return this;
  }

  validFromSlot(slot: number): this {
    this.invalidBefore = slot;
    return this;
  }

  validToSlot(slot: number): this {
    this.invalidAfter = slot;
    return this;
  }

  setMetadata(label: bigint, metadatum: TxMetadatum): this {
    this.metadata = new TxMetadata({
      ...this.metadata?.metadata,
      [label.toString()]: metadatum,
    });
    return this;
  }

  /**
   * Pins the collateral inputs. Left unset, buildooor picks one of the
   * ordinary inputs and derives a collateral return itself.
   */
  setCollateral(utxos: UTxO[]): this {
    this.collaterals = utxos.length > 0 ? utxos : undefined;
    return this;
  }

  /** Overrides the wallet as the destination for change. */
  setChangeAddress(address: Address): this {
    this.changeAddress = address;
    return this;
  }

  /**
   * Refuses to build the two shapes buildooor 0.2.9 cannot produce correctly,
   * rather than letting them fail deep inside the builder (or, worse, come out
   * unbalanced).
   *
   * Both are upstream defects, not limitations of the contracts:
   *
   *  - **non-zero withdrawals** are never added to `totInputValue` in
   *    `initTxBuild`, so the withdrawn rewards do not count towards the
   *    balance and the build fails with "not enough input lovelaces". Zero
   *    withdrawals — the withdraw-zero trick the contracts use to invoke a
   *    validator — are balance-neutral and work fine.
   *  - **certificates** cannot survive normalization: `TxBody` validates them
   *    with `isCertificate` from `dist/ledger/certs`, while
   *    `normalizeITxBuildCert` rebuilds them through the index's
   *    `certificateFromCertificateLike`, which returns the `dist/eras` class.
   *    A certificate that passes the check before normalization fails after
   *    it, so no input form works.
   */
  private assertBuildable(): void {
    const funded = this.withdrawals.find(
      (w) => BigInt(w.withdrawal.amount) > 0n,
    );
    if (funded) {
      throw new Error(
        "buildooor 0.2.9 does not credit withdrawn rewards to the transaction " +
          "balance (`initTxBuild` never adds them to `totInputValue`), so a " +
          `withdrawal of ${BigInt(funded.withdrawal.amount).toString()} lovelace cannot be built. ` +
          "Withdraw-zero is unaffected. This needs a fix in buildooor.",
      );
    }

    if (this.certificates.length > 0) {
      throw new Error(
        "buildooor 0.2.9 cannot attach certificates: `normalizeITxBuildCert` " +
          "converts them with the index's `certificateFromCertificateLike`, " +
          "producing the `dist/eras` class, while `TxBody` validates with " +
          "`isCertificate` from `dist/ledger/certs` and rejects it. " +
          "This needs a fix in cardano-ledger-ts/buildooor.",
      );
    }
  }

  /** The `ITxBuildArgs` this draft describes, given the funding inputs. */
  private toBuildArgs(funding: UTxO[]): ITxBuildArgs {
    const alreadyIn = new Set(
      this.inputs.map((i) => new UTxO(i.utxo as never).utxoRef.toString()),
    );

    return {
      inputs: [
        ...this.inputs,
        ...funding
          .filter((u) => !alreadyIn.has(u.utxoRef.toString()))
          .map((utxo) => ({ utxo })),
      ],
      changeAddress: this.changeAddress ?? this.ctx.walletAddress,
      outputs: this.outputs.length > 0 ? this.outputs : undefined,
      readonlyRefInputs: this.refInputs.length > 0 ? this.refInputs : undefined,
      requiredSigners:
        this.requiredSigners.length > 0 ? this.requiredSigners : undefined,
      withdrawals: this.withdrawals.length > 0 ? this.withdrawals : undefined,
      mints: this.mints.length > 0 ? this.mints : undefined,
      certificates:
        this.certificates.length > 0 ? this.certificates : undefined,
      collaterals: this.collaterals,
      metadata: this.metadata,
      invalidBefore: this.invalidBefore,
      invalidAfter: this.invalidAfter,
    };
  }

  /**
   * Balances, prices and evaluates the transaction.
   *
   * `buildSync` is the real implementation — `TxBuilder.build` is just
   * `async () => this.buildSync(...)` — so calling it directly keeps the one
   * genuinely asynchronous step (fetching the wallet UTxOs to pay fees with)
   * separate from the pure, synchronous build.
   */
  buildSync(funding: UTxO[]): Tx {
    this.assertBuildable();
    // the CEK machine carries budget and log state between evaluations
    this.ctx.txBuilder.resetMachine();
    // no `onScriptInvalid` handler on purpose: buildooor only raises a failed
    // script evaluation when none is installed (with one, `onEvaluationResult`
    // calls it and carries on), so leaving it out is what keeps a rejected
    // script from being handed back as a transaction.
    return this.ctx.txBuilder.buildSync(this.toBuildArgs(funding));
  }

  /**
   * What the wallet still has to put in: everything the transaction pays out
   * (outputs plus certificate deposits) minus everything it already brings in
   * (the inputs added so far, plus withdrawals).
   *
   * Negative entries are left in place; `selectFunding` ignores them. The fee
   * is not included — it is unknown until the transaction is built, which is
   * what the funding headroom covers.
   */
  requiredFromWallet(): Value {
    const stakeDeposit = BigInt(
      this.ctx.protocolParameters.stakeAddressDeposit,
    );

    const paidOut = [
      ...this.outputs.map((o) =>
        o.value instanceof Value ? o.value : new Value(o.value),
      ),
      Value.lovelaces(stakeDeposit * BigInt(this.certificates.length)),
    ].reduce((acc, v) => Value.add(acc, v), Value.zero);

    const broughtIn = [
      ...this.inputs.map((i) => new UTxO(i.utxo as never).resolved.value),
      ...this.withdrawals.map((w) =>
        Value.lovelaces(BigInt(w.withdrawal.amount)),
      ),
    ].reduce((acc, v) => Value.add(acc, v), Value.zero);

    return Value.sub(paidOut, broughtIn);
  }

  /**
   * Selects wallet UTxOs to cover the shortfall, then builds.
   *
   * Async only because of the UTxO query; use `buildSync` directly if the
   * funding inputs are already in hand.
   */
  async build(headroomLovelace?: bigint): Promise<Tx> {
    return this.buildSync(
      await this.ctx.selectFunding(
        this.requiredFromWallet(),
        headroomLovelace ?? this.ctx.defaultFundingHeadroom,
      ),
    );
  }
}
