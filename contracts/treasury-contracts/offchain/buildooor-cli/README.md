# buildooor-cli

A parallel build of the treasury CLI that constructs transactions with
[`@harmoniclabs/buildooor`](https://github.com/HarmonicLabs/plu-ts) instead of
Blaze. The Blaze CLI in [`../cli`](../cli) is untouched; the two are
interchangeable on the same instance.

```bash
bun run buildooor-cli/cli.ts <command>     # publish | initialize | fund | disburse | pause | resume | withdraw
bun run build:buildooor-cli                # bundle to dist/buildooor-cli
```

It reads the same `.env` / `.env.local` (`BLOCKFROST_KEY`, `WALLET_ADDRESS`),
the same `metadata.json`, and presents the same prompts, and it likewise only
ever produces **unsigned** transactions for an external signer.

Those files are resolved against the offchain root rather than the working
directory, so the CLI behaves the same wherever it is started from — including
`cd buildooor-cli && bun cli.ts`. (The blaze CLI resolves `metadata.json`
against the cwd, so running it from elsewhere quietly starts from an empty
registry and leaves a stray empty file behind, since it opens with the `a+`
flag.) See `paths.ts`.

## Layout

| path | replaces | notes |
| --- | --- | --- |
| `contracts/data.ts` | `src/generated-types/contracts.ts` | Hand-written Plutus codecs — there is no buildooor blueprint codegen |
| `contracts/scripts.ts` | `src/shared/index.ts` | Parameter application via `@harmoniclabs/uplc`, script addresses, reward accounts |
| `contracts/value.ts` | `coreValueToContractsValue` & co. | `Value` ⇄ aiken dict conversions |
| `metadata/permission.ts` | `src/metadata/types/permission.ts` | Copied so it does not drag in the Blaze blueprint types |
| `metadata/tx-metadata.ts` | `src/metadata/shared.ts` | Label-1694 metadata as `TxMetadatum` |
| `providers/blockfrost.ts` | `@blaze-cardano/query`'s Blockfrost | buildooor leaves providers to the caller |
| `providers/custom.ts` | `cli/custom.ts` | Interactive provider; no longer prompts for ex-budgets |
| `tx/draft.ts` | `blaze.newTransaction()` | Chainable wrapper over `ITxBuildArgs`, built via `TxBuilder.buildSync` |
| `tx/treasury.ts`, `tx/vendor.ts` | `src/treasury/*`, `src/vendor/*` | The transaction builders |
| `paths.ts` | — | Resolves `.env` and `metadata.json` against the offchain root, not the cwd |
| `utils/script-data-hash.ts`, `utils/fix-script-data-hash.ts` | `utils/replaceScriptDataHash.ts` | Recomputes a transaction's `script_data_hash` instead of hardcoding it |
| `utils/decode-tx.ts`, `utils/rebuild-tx.ts` | — | Reads a serialized transaction back into build arguments and rebuilds it |
| `shared.ts`, `cli.ts`, command dirs | `cli/*` | Prompts and command wiring |

## `disburse-config.json`

`disburse` can take its arguments from a JSON file instead of prompts. It reads
`./disburse-config.json` when that file exists, or whatever `--config` names:

```bash
bun run buildooor-cli/cli.ts disburse                      # ./disburse-config.json if present, else prompts
bun run buildooor-cli/cli.ts disburse --config ./payout.json
```

A missing *default* file just means "prompt for everything", exactly as before;
a missing *explicitly named* file is an error. See
[`disburse-config.example.json`](./disburse-config.example.json).

| field | required | meaning |
| --- | --- | --- |
| `recipient` | yes | Bech32 address. Must have a key-hash payment credential and match the provider's network |
| `amountLovelace` | yes | Whole lovelace, as a string or number. Use a string above 2⁵³ |
| `instance` | no | Registry token policy id, selecting the instance from `metadata.json`. Omitted → pick from a list |
| `input` | no | Treasury UTxO to spend, `txId#index`. Omitted → the only one, or a prompt |
| `signers` | no | Key hashes to declare as required signers. Omitted → chosen by prompt |
| `after` | no | Build a post-expiration disbursement (default `false`) |
| `datumCbor` | no | Hex-encoded inline datum for the recipient output |

Validation is strict and unknown fields are rejected rather than ignored — for
a command that moves funds, a silent typo is worse than a hard failure. Notably
`signers` is **not** defaulted to every key in the permission tree: every
declared signer must actually sign, so over-declaring would produce a
transaction that can never be submitted. Omit it to be asked instead.

The transaction dialog at the end (copy / save / submit) stays interactive.

This is buildooor-CLI-only; `../cli` is unchanged.

## Fixing a stale `script_data_hash`

`script_data_hash` covers `redeemers ‖ datums ‖ language_views`, so it goes
stale when the redeemers change or the protocol's cost models are updated, and
a node then rejects an otherwise fine transaction.

```bash
bun run buildooor-cli/utils/fix-script-data-hash.ts --dry-run   # report
bun run buildooor-cli/utils/fix-script-data-hash.ts             # rewrite in place
bun run buildooor-cli/utils/fix-script-data-hash.ts --file ./other.unsigned
```

It defaults to `tx.unsigned` at the project root, recomputes the hash from the
current cost models, and rewrites the envelope with **only** those 32 bytes
changed. Two safeguards: it re-encodes the unmodified parse first and refuses
unless that reproduces the input byte for byte, and it leaves the file alone
when the hash is already correct.

It works on the parsed CBOR rather than through `Tx.fromCbor`, because the hash
has to be taken over the redeemer/datum bytes *as they sit in the file* (which
is what the node hashes), and because `Tx.fromCbor` cannot read a transaction
carrying metadata at all — see issue 3 below.

Two wrinkles worth knowing:

- **Both redeemer encodings are handled.** Conway allows redeemers as a list or
  as a map keyed by `[tag, index]`; blaze emits the map form, buildooor the
  list form. buildooor's own `getScriptDataHash` only looks for a `CborArray`,
  so on a blaze-built transaction it silently sees no redeemers and hashes as
  if there were none.
- **Language versions are assumed to be V3** when the transaction carries no
  inline scripts, since a reference script's language is not visible without
  resolving it. Override with `--languages v1,v3` if that is ever wrong.

The existing `utils/replaceScriptDataHash.ts` does the same job with a
hardcoded hash pasted from a node error; this computes it.

## Rebuilding a stale transaction

When the redeemer budgets are wrong — usually because they were evaluated
against different protocol parameters — the fee is wrong too, and patching the
hash alone is not enough. `rebuild-tx.ts` reassembles the transaction from its
own parts and lets buildooor re-derive everything that depends on evaluation:

```bash
bun run buildooor-cli/utils/rebuild-tx.ts --dry-run
bun run buildooor-cli/utils/rebuild-tx.ts                  # overwrite in place
bun run buildooor-cli/utils/rebuild-tx.ts --out ./fixed.unsigned
```

**Preserved**, taken straight from the original: spend inputs (with their
redeemers), reference inputs, collateral inputs, outputs, required signers, the
validity interval, mint and withdrawal entries, and metadata. Inputs are handed
back in their original serialized order, so a transaction that is already
consistent rebuilds byte for byte.

**Recomputed**: redeemer execution units, fee, change, the script data hash and
the auxiliary data hash.

The change output is the one thing that cannot be preserved *and* have the fee
recomputed — the difference has to land somewhere. One output is therefore
rebuilt as change: by default the **last** one paying the change address with no
datum and no reference script. Address alone is not enough to identify it (a
disbursement back to the signing wallet looks identical), so the choice is
always printed, and `--change-index` overrides it. `--keep-all-outputs` instead
preserves every output and lets buildooor append a new one.

Two subtleties the implementation depends on:

- **Redeemer indices address the *sorted* input set**, not the order the inputs
  are serialized in — and those differ in practice, since blaze does not
  pre-sort. Matching redeemers by serialized position binds them to the wrong
  input, which then fails phase-2 for no visible reason.
- **Inputs are passed back in serialized order** rather than sorted, which is
  what makes the rebuild reproduce the original bytes. buildooor sorts
  internally when assigning redeemer indices, so this does not disturb them.

Before writing, the rebuilt transaction is checked for value conservation
(`inputs == outputs + fee`) independently of what the builder believes.

## Behavioural differences from the Blaze CLI

- **Coin selection is explicit.** Blaze's `TxBuilder` pulls wallet UTxOs in
  during `complete()`; buildooor expects the caller to supply inputs. Each
  transaction therefore works out its own shortfall — outputs plus deposits,
  minus what the inputs and withdrawals already bring in
  (`TxDraft.requiredFromWallet`) — and `CliContext.selectFunding` covers it
  from the wallet plus 5 ADA of headroom for the fee and collateral, taking
  ada-only UTxOs smallest-first. buildooor's own `keepRelevant` is not used;
  see below.
- **Scripts are evaluated locally.** buildooor runs its own CEK machine, so the
  custom provider no longer asks the operator for execution budgets, and a
  transaction that fails phase-2 fails at build time.
- **Project files are found from any directory**, as described above.
- **`readMetadataFromFile` has no side effects.** The Blaze version
  reconstructs missing `scripts` entries and rewrites `metadata.json` as a side
  effect of reading it; here `getConfigs` derives the scripts in memory instead.
- **The allowlist prompts for `deregistration`.** `AllowlistConfig` has a
  `deregistration` field that `cli/treasury/fund.ts` never supplies, so that
  path cannot serialise its script parameters. This CLI asks for it.
- **Plutus map framing.** `plutus-data` writes maps with an indefinite length
  (`bf…ff`) where Blaze writes a definite one (`a1…`). Both decode to the same
  `Data` and the ledger hashes whatever bytes it receives, so datums and
  redeemers remain interchangeable between the two CLIs.

## Upstream issues worked around

Several bugs in the Harmonic Labs packages are routed around rather than
patched; each has a comment at the workaround site.

1. **`TxBuilderRunner.addInput` rejects reference scripts**
   (`buildooor` ≤ 0.2.9, `TxBuilderRunner.js` `_pushInput`). The guard reads

   ```js
   if (!isIUTxO(script_or_ref) || !(script_or_ref instanceof Script)) { … }
   ```

   Nothing is both an `IUTxO` and a `Script`, so the test always passes, and
   the inner check then throws for exactly the reference-script case it is
   meant to accept. Since every treasury/vendor spend uses a published
   reference script, the runner is unusable here — `tx/draft.ts` assembles
   `ITxBuildArgs` and calls `TxBuilder.buildSync` instead.

2. **Duplicate metadata class trees** (`cardano-ledger-ts`). The package ships
   `dist/tx/metadata/*` and `dist/eras/common/tx/metadata/*`; the index
   re-exports the latter, while `AuxiliaryData` (also from the index) is built
   against the former, so metadata created from the public entry point fails
   `AuxiliaryData`'s `instanceof` check. `metadata/tx-metadata.ts` imports the
   `dist/tx` copies deliberately.

3. **`AuxiliaryData` cannot round-trip metadata-only aux data**
   (`cardano-ledger-ts`). `fromCborObj` requires all four optional script
   arrays to be present, but `toCborObj` omits empty ones. The emitted bytes
   are correct per the Conway CDDL — `tests/build-live.test.ts` verifies the
   tag-259 structure and the body's `auxiliary_data_hash` by hand — only the
   library's own decoder rejects them.

4. **`keepRelevant` cannot be used for coin selection** (`buildooor`). Given a
   `Value` it calls `Object.keys` on the array returned by `toUnits()`, so the
   requirement is lost and it selects nothing; given a record, its
   `enoughValueHasBeenSelected` check computes `quantity + unit === a.unit`,
   which parses as `(quantity + unit) === a.unit` and is never true, so it
   never stops early and selects the entire wallet. `CliContext.selectFunding`
   does the selection instead.

5. **Reward accounts and certificates hit the same duplicate-tree problem as
   the metadata classes.** `TxWithdrawals` validates `rewardAccount` against
   the `dist/ledger` `StakeAddress`, so the index's class is rejected with
   "invalid 'withdrawals' field" — `contracts/scripts.ts` builds reward
   accounts from `dist/ledger` (identical bech32, and note that passing a bare
   `Hash28` instead is *not* a fix: `TxWithdrawals` would build a `stakeKey`
   account, which is wrong for these script-controlled accounts, and default
   the network to mainnet).

Two smaller Blockfrost-side adaptations live in `providers/blockfrost.ts`:
cost models are converted from the raw positional array into buildooor's named
form (its `TxBuilder` spreads the model into a plain object, which would turn
an array into `{0: …}`; and Blockfrost's own named form spells one V3
parameter differently), and `minfeeRefScriptCostPerByte` is passed as a
`CborPositiveRational` because buildooor reads `.num`/`.den` off it.

## Known blockers

Two commands cannot currently be built, and `TxDraft` refuses them with an
explanatory error rather than emitting something the chain would reject. Both
are upstream defects, not problems with the contracts:

- **`initialize`** (treasury withdrawal). `initTxBuild` never adds withdrawals
  to `totInputValue`, so withdrawn rewards do not count towards the balance and
  the build fails with "not enough input lovelaces". Withdraw-*zero* — what the
  contracts use to invoke a validator, as in `disburse` and the allowlist — is
  balance-neutral and unaffected, which is why every other command works.
- **Registering a stake credential**, i.e. `publish` → "Register the script
  hash? Yes", and publishing an allowlist script in `fund`. Certificates cannot
  survive normalization: `TxBody` validates them with `isCertificate` from
  `dist/ledger/certs`, while `normalizeITxBuildCert` rebuilds them through the
  index's `certificateFromCertificateLike`, which returns the `dist/eras`
  class. A certificate that passes the check *before* normalization fails
  *after* it, so no input form works.

Neither is fixable from the caller side; both are small fixes in
buildooor/cardano-ledger-ts. The reference-script publishing half of `publish`
(without registration) works.

## Tests

```bash
bun test ./buildooor-cli/tests/
```

- `data-parity.test.ts` — every codec against the Blaze schemas, including the
  live configuration in `metadata.json`.
- `script-parity.test.ts` — parameter application, script hashes, script
  addresses and reward accounts against the Blaze blueprint classes.
- `metadata-parity.test.ts` — byte-identical label-1694 metadata, including the
  64-byte text chunking.
- `provider-live.test.ts` — read-only Blockfrost queries; slot arithmetic is
  compared against Blaze's. Skipped without `BLOCKFROST_KEY`.
- `disburse-config.test.ts` — the `disburse-config.json` validation rules.
- `coin-selection.test.ts` — wallet selection covers the requirement without
  reaching for treasury-sized UTxOs.
- `script-data-hash.test.ts` — both redeemer encodings, body patching, and
  (live) that recomputation reproduces the hash buildooor itself produced.
- `rebuild-tx.test.ts` — set unwrapping, canonical ordering, redeemer/mint/
  withdrawal decoding, change selection, and (live) that rebuilding a freshly
  built transaction reproduces it byte for byte.
- `build-live.test.ts` — builds real `disburse` (both prompted and
  config-driven) and `fund` transactions against live chain state and lets
  buildooor evaluate the scripts. Nothing is submitted. Skipped without
  `BLOCKFROST_KEY` and `WALLET_ADDRESS`.

`initialize` (treasury withdrawal) has no live build test because the reward
account currently has a zero withdrawable balance.
