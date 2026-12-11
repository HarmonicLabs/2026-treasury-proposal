# Milestone 3 - Developer Tooling & IDE Experience

**Milestone:** 3, Developer Tooling & IDE Experience (Q4 2026)
**Report date:** 2026-12-11
**Compiler version delivered:** `@harmoniclabs/pebble` and `@harmoniclabs/pebble-cli` 0.6.4, tag [`v0.6.4`](https://github.com/HarmonicLabs/pebble/tree/v0.6.4) (commit `e3886124`). The REPL and the sourcemaps were released in 0.6.0 on 2026-11-20, tag [`v0.6.0`](https://github.com/HarmonicLabs/pebble/tree/v0.6.0) (commit `4374aea5`)
**Tool versions delivered:** `@harmoniclabs/buildooor` 0.3.0, tag [`v0.3.0`](https://github.com/HarmonicLabs/buildooor/tree/v0.3.0) (commit `284672f4`), and `@harmoniclabs/plutus-machine` 3.1.0, tag [`v3.1.0`](https://github.com/HarmonicLabs/plutus-machine/tree/v3.1.0) (commit `94402882`)

## Acceptance criteria status

| # | Acceptance criterion | Status |
|---|---|---|
| 1 | The Pebble CLI `pebble repl` (or equivalent) commands work on a freshly cloned example project, reproducible from a public README walkthrough | **Met**: the walkthrough is the [Try it in the REPL](https://github.com/HarmonicLabs/pebble/blob/v0.6.4/README.md#try-it-in-the-repl) section of the Pebble README. It installs the CLI from npm, clones the repository, starts `pebble repl` in the example project [`examples/uplc-cape`](https://github.com/HarmonicLabs/pebble/tree/v0.6.4/examples/uplc-cape), imports the project's `factorial` and `fibonacci` functions and calls them. Followed on 2026-12-11 on a fresh clone with [`@harmoniclabs/pebble-cli@0.6.4`](https://www.npmjs.com/package/@harmoniclabs/pebble-cli/v/0.6.4) from npm, the session returns the values the README shows (120, 55 and 46368). The same session is a test of the repository's CI on Linux, macOS and Windows ([run](https://github.com/HarmonicLabs/pebble/actions/runs/48776229893), section 1) |
| 2 | Buildooor support for sourcemaps | **Met**: [`@harmoniclabs/buildooor@0.3.0`](https://www.npmjs.com/package/@harmoniclabs/buildooor/v/0.3.0), published on 2026-11-20. Its `TxBuilder` takes the source maps the Pebble compiler writes (`sourceMaps` option), and when a script fails the error names the Pebble file, line and column and the open function calls ([README](https://github.com/HarmonicLabs/buildooor/blob/v0.3.0/README.md#source-maps-where-a-script-failed), [documentation](https://github.com/HarmonicLabs/buildooor/blob/v0.3.0/docs/SOURCE_MAPS.md)). Public demo: `npm run demo:sourcemap` in the `examples/` folder of the Pebble repository builds a refund before the escrow's deadline and prints `failed at src/index.pebble:81:13`, the line of the deadline check ([source](https://github.com/HarmonicLabs/pebble/blob/v0.6.4/examples/two-party-escrow/offchain/refund-too-early.ts)). Run on 2026-12-11 on a fresh clone with the npm releases, and in CI on the three systems (section 3) |

Note on Milestone 2, criterion 3: the UPLC-CAPE maintainers merged Pebble's
`fibonacci` and `factorial` entries on 2026-12-01
([#283](https://github.com/IntersectMBO/UPLC-CAPE/pull/283) for Pebble 0.5.0,
[#284](https://github.com/IntersectMBO/UPLC-CAPE/pull/284) for 0.6.0). Both are on
the [live report](https://intersectmbo.github.io/UPLC-CAPE/).

---

## 1. REPL

`pebble repl` evaluates Pebble line by line with the files of the project it is
started in. The plan for this milestone was to harden it and add the public README
walkthrough; 0.6.0 delivers both.

- **Reads the project**: the nearest `pebble.config.json` (or `--config`) gives the
  compiler options, and `import` resolves from the working directory, so the
  project's own functions can be imported and called. The REPL writes nothing.
- **A session**: `const`, `let`, `function`, `struct`, `import` and `contract` are
  kept for the lines after. Redeclaring a name replaces it, a statement that changes
  a `let` (an assignment, a loop) is kept, and a line that fails changes nothing.
- **Values and costs**: an expression shows its value in Pebble syntax
  (`P{ x: 1, y: 2 }`, `[1, 2, 3]`, `#abcd`) with the cpu and memory the line cost,
  measured on the same CEK machine as `pebble test`.
- **Tests and contracts**: `test name() { ... }` runs at once and reports PASS or
  FAIL with the location. A contract is type-checked.
- **Errors**: every diagnostic of the line is shown with the line underlined. A
  failing `assert` or builtin shows where it failed, also inside a function entered
  earlier or in an imported file, with the open calls.
- **Budget**: a line can spend the mainnet per-transaction limit (10,000,000,000 cpu
  and 16,500,000 mem), so an endless loop stops with "out of budget".
- **Commands and input**: `:help`, `:list`, `:reset` and `:quit`; a history file;
  piped input (`pebble repl < session.txt`) runs every line and exits with 1 if a
  line failed.
- **For other tools**: `ReplSession` is the REPL without a terminal. Its
  `eval( line )` returns the value, the diagnostics, the logs, the budget and the
  tests' results.

The walkthrough of the README:

```bash
npm install -g @harmoniclabs/pebble-cli
git clone https://github.com/HarmonicLabs/pebble.git
cd pebble/examples/uplc-cape
pebble repl
```

```text
pebble> import { factorial } from "./src/factorial.pebble";
pebble> factorial(5)
120
cpu: 2667929 | mem: 10621
pebble> import { fibonacci } from "./src/fibonacci.pebble";
pebble> fibonacci(10)
55
cpu: 6145504 | mem: 24147
pebble> const n = factorial(4);
pebble> fibonacci(n)
46368
cpu: 16584877 | mem: 63233
pebble> :quit
```

The example project repeats the session in its own
[README](https://github.com/HarmonicLabs/pebble/blob/v0.6.4/examples/uplc-cape/README.md).
CI runs both README sessions with piped input on every push, on Linux, macOS and
Windows, and compares the output with what the READMEs show
([test](https://github.com/HarmonicLabs/pebble/blob/v0.6.4/packages/pebble-cli/test/repl.test.mjs)).
Further CLI tests cover a failing line, multi-line input, the budget, the commands,
a start from a subdirectory, `--config`, and that the REPL writes nothing. The
session logic has its own suites in the compiler (`ReplSession`, `replSyntax`).

## 2. Sourcemaps

- **A map next to every script**: `pebble compile` and `pebble export` write
  `out/out.flat.map` next to `out/out.flat`. The script is unchanged: with maps on
  or off its bytes are identical.
- **`pebble test` says where a test failed**, with the open calls:

  ```text
    FAIL  small_input  [cpu: 1190152, mem: 6404]
          error: explicit error from uplc
          at check (src/index.pebble:6:5)
          at entry (src/index.pebble:11:15)
          at test small_input (src/index.test.pebble:4:26)
  ```

  `pebble test --json` carries the same `location` and `stack`.
- **Locations hold through the optimizer**: two asserts merged into one `error`
  report the one whose condition was false; an `if( x ) fail;` whose failing branch
  is pruned reports the `if`; a helper copied into its caller keeps its own frame.
  The `compiler.sourceMap` suite pins the exact `file:line:column` of each case.
- **An open format**: the map format (version 1) belongs to
  `@harmoniclabs/plutus-machine` 3.1.0 and is documented in its
  [README](https://github.com/HarmonicLabs/plutus-machine/blob/v3.1.0/README.md#source-maps-where-a-script-failed).
  Any compiler can emit it, and `locateFailure` gives the failing location and the
  open calls of any script that has a map.
- **Traces at no on-chain cost**: `removeTraces` compiles the script as if its
  `trace` statements and the messages of `assert` and `fail` were not there, and
  the map keeps them. `pebble test`, `pebble debug` and buildooor print them back
  where they would have run. The UPLC-CAPE `two_party_escrow` example goes from
  1,325 to 821 bytes.
- **Options and API**: `sourceMap` (default `true`), `sourceMapContent` (the map
  holds the source texts), `Compiler.compileWithSourceMap()` and
  `Compiler.exportWithSourceMap()`.

## 3. Sourcemaps in buildooor

buildooor 0.3.0 reads the compiler's maps:

```ts
const txBuilder = new TxBuilder( protocolParameters, genesisInfos, {
    sourceMaps: [ readFileSync( "out/out.flat.map", "utf8" ) ]
});
```

```text
script '3464b679440b77c3f759beb5384bc00407a81405ce60c05322d90749' consumed with Spend redeemer and index '0'
failed at src/index.pebble:81:13
    at TwoPartyEscrow (src/index.pebble:81:13)
```

- **`sourceMaps` and `addSourceMap`**: a failing script reports
  `failed at <file>:<line>:<column>`, the failing line when the map holds the
  sources, and the open function calls. A map matches its script with or without
  applied parameters.
- **Callbacks**: `onScriptInvalid` and `onScriptResult` receive the location, and
  the results of `validatePhaseTwoVerbose` have a `failure` field.
- **Traces**: a script compiled with `removeTraces` fails with its traces back in
  the logs, from the map.
- **Saved evaluations**: with `saveFailedEvaluations` every failing script is saved
  to a file that `pebble debug --eval <file>` replays (section 4).
- **Scripts that pass cost nothing more**: only a failed script with a matching map
  is evaluated again, on a separate machine.

The output above is the demo of the Pebble repository
([`refund-too-early.ts`](https://github.com/HarmonicLabs/pebble/blob/v0.6.4/examples/two-party-escrow/offchain/refund-too-early.ts),
`npm run demo:sourcemap` in `examples/`): the buyer asks the escrow for a refund 100
seconds before the deadline, and line 81 of the escrow is
`assert txEarliest > deadline;`. `npm run golden:sourcemap` does the same for every
failure site of both example contracts, each triggered by its own transaction and
reported at its own line: 18 transactions on the escrow and 16 on the vesting
contract give the expected result. Both commands build and evaluate locally, with
no node, and CI runs them on Linux, macOS and Windows
([run](https://github.com/HarmonicLabs/pebble/actions/runs/48776229893)).
buildooor's own suite covers the feature in
[`TxBuilder.build.sourceMaps.test.ts`](https://github.com/HarmonicLabs/buildooor/blob/v0.3.0/src/__tests__/TxBuilder.build.sourceMaps.test.ts).

## 4. Debugger and profiler

`pebble debug` records one evaluation, a test (`--test <name>`) or a script
evaluation buildooor saved (`--eval <file>`), and prints it statement by statement
in source order: each call under the statement that makes it, the values the
statements declare, and every variable in scope at the failing statement. For an
`accept` of the escrow after its deadline (the list of variables is left out here):

```text
accept  src/index.pebble
  #1   42  const { tx, spendingRef, state: { deadline } } = context;  deadline = 1000000000
  #2   44  const sellerPkh = this.seller                     sellerPkh = #008b47844d92812f...
  #3   45  assert tx.requiredSigners.includes( sellerPkh );
  #4   49  const Finite{ n: txLatest } = tx.validityInterval.to.boundary  txLatest = 1000001000
  #5   50  assert txLatest <= deadline;                      <- failed
failed: explicit error from uplc (cpu 16082203, mem 50066)
```

- **Views**: `--step N` prints one step in full, `--all` the variables at every
  step, `--json` the run as JSON for tools and AI agents.
- **Source names and types**: variables are decoded with their types
  (`TxOutRef{ id: #..., index: 0 }`, `Some{ value: 7 }`, `true` for a boolean read
  from data).
- **No change to the script**: the debug information stays in memory; the program
  and `out.flat.map` are the ones `pebble compile` writes.
- **API**: `Compiler.debugTest()` and `Compiler.debugScript()` return a `DebugRun`
  (steps, frames, the variables at each step, `next` and `prev`).

[`examples/debugger-golden.ts`](https://github.com/HarmonicLabs/pebble/blob/v0.6.4/examples/debugger-golden.ts)
replays every refused case of both example contracts through the debugger (30 of 30
cases pass).

In 0.6.4, `pebble profile` (`Compiler.profileTest()` and `Compiler.profileScript()`)
adds a streaming execution-budget and script-size profiler for tests (`--test`) and
saved evaluations (`--eval`). It attributes CPU, memory, per-transaction execution
cost estimates, builtins versus CEK overhead, hot source lines and script bytes
back to Pebble functions and lines, with `--json` output and `--diff <file>`
comparisons against a baseline.

## 5. Editor support

The proposal asks for sourcemap support sufficient for the LSP to surface error
locations in the original Pebble source. The compiler side is in 0.6.0:

- **Failures with locations**: a test result carries the `location` of its failure
  and the `stack` of open calls (`TestIterationResult.error`), each a file, line and
  column of the Pebble source.
- **`Compiler.check()` for editors**: it goes past errors, so every file and
  statement the parser kept is type-checked while the text is being written, and it
  answers for every file of the project.
- **Symbol index**: `CheckResult.symbols` indexes declarations and their uses
  (`symbolAt`, `definitionOf` through imports, `references`, `declarationsOf`,
  `visibleAt`), which is what go to definition, references, rename and completion
  need.
- **Types per file**: `typeAt( file, offset )` and `entriesOf( file )`.
- **`tokenize( text )`**: the tokens of a text with their ranges.
- **Debug runs**: `Compiler.debugTest()` and `Compiler.debugScript()` give a debug
  adapter the steps, frames and variables of section 4.

The 0.6.0 of the VS Code extension, built on these, is planned for the next
quarter (section 10).

## 6. Language and compiler

- **0.6.0, language**: forms the documentation describes compile and run: map
  literals, `+` on bytes and `+=` wherever `+` applies, destructuring the result of
  `unConstrData`, `Optional<T>.toData()`, functions and constants in any order,
  `using` inside a function, `==` and `!=` on an `Optional`, `List<Optional<T>>`,
  a variable narrowed by `is` used as a value, casts between lists, a runtime
  struct in a field of a runtime struct. The
  [changelog](https://github.com/HarmonicLabs/pebble/blob/v0.6.4/packages/pebble/CHANGELOG.md)
  lists each one. They come from writing a multi-file project with the compiler:
  entries 49 to 88 of the repository's `PEBBLE_BUGS.md`, all 40 closed.
- **0.6.0, the ledger's encodings**: a `boolean` converted to data is `Constr 0`
  for `false` and `Constr 1` for `true`, as the ledger has it, and the six BLS12-381
  `compress`, `uncompress` and `hashToGroup` builtins have the numbers Plutus
  encodes them with. The changelog says which contracts get a new hash.
- **0.6.0, diagnostics**: warning 6133 (a `const` whose value could fail and is
  never used) and warning 6134 (a failing value read only on some paths); clearer
  parser errors.
- **0.6.1**: every package the compiler imports is a listed dependency, so strict
  package managers (pnpm without hoisting, Yarn PnP) install a CLI that starts.
- **0.6.2**: `match` and `case` on an `int`, compiled to one UPLC `case` when the
  integers are close. Sixteen arms cost 96,100 cpu whichever arm runs, in 60 bytes;
  the same arms as a chain of `if`s cost 1,236,433 to 2,981,428 cpu in 205 bytes.
  Also `fail` as an arm of an expression, and one statement with its `;` as the
  body of an `if` or of a `when`.
- **0.6.3**: projects under Windows paths compile and resolve imports across
  `compile`, `export`, `test` and `repl --config`; top-level `using` statements and
  callable function-valued struct fields; Plutus V3 optimization passes (hoisting
  under-saturated pure builtin applications out of loops and functions, V3 bitwise
  builtin floating, post-let eta-reduction) and O(1) weight caching on deep IR
  graphs.
- **0.6.4**: streaming execution-budget and script-size profiler (`pebble profile`,
  section 4); integer native constant folding (`subtractInteger`, `multiplyInteger`)
  and commutative partial-builtin hoisting; expanded single-use let-binding
  inlining; opt-in closed UPLC constant folding
  (`uplcOptimizations.foldClosedConstants`).

## 7. Library maintenance

No protocol parameter update was enacted on mainnet in the window: mainnet has run
protocol version 11.0 for the whole quarter (checked on 2026-12-08), and so have
preview and preprod. The libraries were released in the window with what the
tooling above needed and with the Dijkstra work in progress:

- **`@harmoniclabs/plutus-machine`** 3.0.5 (2026-10-28) and 3.1.0 (2026-11-20): a
  step hook, source maps (`locateFailure`), recorded and saved evaluations,
  `evalAsync` (crypto builtins on WebCrypto), and division costed as the network's
  protocol version costs it. Results and budgets are tested against the Plutus
  conformance suite of January 2026.
- **`@harmoniclabs/uplc`** 2.0.8 (2026-11-20) and 2.0.9 (2026-12-03): the text of a
  term reads back as the term, BLS and value constants parse, and the BLS builtins
  have Plutus' numbers.
- **`@harmoniclabs/cardano-ledger-ts`** 0.6.0 (2026-10-26) and 0.6.1 (2026-11-20):
  Dijkstra protocol parameters 38 to 56, genesis and V4 cost model, Leios endorser
  references, certificates and block checks, and the Dijkstra CDDL vendored again
  from cardano-ledger. Three community pull requests were merged
  ([#22](https://github.com/HarmonicLabs/cardano-ledger-ts/pull/22),
  [#23](https://github.com/HarmonicLabs/cardano-ledger-ts/pull/23),
  [#24](https://github.com/HarmonicLabs/cardano-ledger-ts/pull/24)).
- **`@harmoniclabs/ouroboros-miniprotocols-ts`** 0.0.6-dev0 (2026-10-26): the port to
  cbor 2.x, era-wrapped replies, TxMonitor indices and a `HandshakeServer`.
- **`@harmoniclabs/buildooor`** 0.2.10 (2026-10-26) and 0.3.0 (2026-11-20), besides
  the source maps: division costed as the network's protocol version costs it, so
  that budgets equal those of
  `cardano-cli conway transaction calculate-plutus-script-cost` to the unit,
  required signers in the ledger's order, reference scripts on spent inputs counted
  in the fee (community pull request
  [#14](https://github.com/HarmonicLabs/buildooor/pull/14)), and inputs whose datum
  is given by hash validated with their datum.

## 8. Work inventory

**Releases**

- `@harmoniclabs/pebble` and `@harmoniclabs/pebble-cli`
  [0.6.0](https://www.npmjs.com/package/@harmoniclabs/pebble/v/0.6.0) (2026-11-20),
  [0.6.1](https://www.npmjs.com/package/@harmoniclabs/pebble/v/0.6.1) (2026-12-03),
  [0.6.2](https://www.npmjs.com/package/@harmoniclabs/pebble/v/0.6.2) (2026-12-04),
  [0.6.3](https://www.npmjs.com/package/@harmoniclabs/pebble/v/0.6.3) (2026-12-10) and
  [0.6.4](https://www.npmjs.com/package/@harmoniclabs/pebble/v/0.6.4) (2026-12-11);
  tags `v0.6.0` to `v0.6.4`. The release notes are the
  [changelog](https://github.com/HarmonicLabs/pebble/blob/v0.6.4/packages/pebble/CHANGELOG.md).
- [`@harmoniclabs/buildooor` 0.3.0](https://www.npmjs.com/package/@harmoniclabs/buildooor/v/0.3.0)
  (2026-11-20), tag `v0.3.0`;
  [changelog](https://github.com/HarmonicLabs/buildooor/blob/v0.3.0/CHANGELOG.md).
- [`@harmoniclabs/plutus-machine` 3.1.0](https://www.npmjs.com/package/@harmoniclabs/plutus-machine/v/3.1.0)
  (2026-11-20), tag `v3.1.0`.
- [`@harmoniclabs/uplc` 2.0.9](https://www.npmjs.com/package/@harmoniclabs/uplc/v/2.0.9)
  (2026-12-03), tag `v2.0.9`.
- [`@harmoniclabs/cardano-ledger-ts` 0.6.1](https://www.npmjs.com/package/@harmoniclabs/cardano-ledger-ts/v/0.6.1)
  (2026-11-20), tag `v0.6.1`.

Pebble monorepo, `v0.6.4` (on top of `v0.5.0`, 85 commits):

| commit | content |
|---|---|
| `978ad23b` | sourcemaps (`out.flat.map`) and failure locations in `pebble test` |
| `c48b1ce3`, `7e25271b` | examples: the source map demo and the golden tests on both example contracts |
| `0342ab92`, `55de2b27` | debugger: a recorded run in source order with the variables' values; `pebble debug` |
| `20cc8172` | examples: debugger golden over every refused case of both contracts |
| `68d66a0e`, `85fb5452` | `ReplSession`; `pebble repl` reads the project and runs piped input |
| `b134f45b` | `removeTraces` removes the traces before optimizing; the source map keeps them |
| `dfcabdb4`, `528b4a0f` | warnings 6133 and 6134; clearer parser errors |
| `d7f93c3c`, `b392448e`, `9bdc5d60`, `f846d866` | `tokenize`, `check()` for editors, the symbol index |
| `d1349714`, `8053d529`, `cfe71685`, `fe3f29bf` | language and backend work found writing a multi-file project (`PEBBLE_BUGS` 49 to 85) |
| `ba252818`, `1538358d` | a boolean as data and the BLS builtin numbers as the ledger has them |
| `4374aea5` | release 0.6.0 on the published dependencies (tag `v0.6.0`) |
| `9f8e6c75` | release 0.6.1: every dependency listed (tag `v0.6.1`) |
| `da4cfbec`, `590020d0` | `match` and `case` on an `int`, `fail` as an arm, single-statement bodies |
| `bac9d7f3` | release 0.6.2 (tag `v0.6.2`) |
| `6d4fac9c` ([pebble#32](https://github.com/HarmonicLabs/pebble/pull/32)) | projects under Windows paths compile; README and `BENCHMARKS.md` updated to the live UPLC-CAPE report of 2026-12-07 |
| `8b108d1b`, `53c67511`, `dbb03dc6` | top-level `using`, V3 partial-builtin hoisting and post-let eta-reduction; release 0.6.3 (tag `v0.6.3`) |
| `bd1f57ac` | streaming execution-budget and script-size profiler (`pebble profile`, `Compiler.profileTest`, `Compiler.profileScript`) |
| `04f7fa89`, `56fdcc6a`, `e3886124` | V3 IR/UPLC optimizations (integer constant folding, single-use inlining, closed UPLC folding); release 0.6.4 (tag `v0.6.4`) |

**Verification**: the compiler suite grew from 934 to 1,493 passing tests (168
suites; 12 skipped on Linux, 10 on macOS and Windows, 5 todo) with zero failures,
in 29 new test files. On their release commits, CI passes 115 tests for buildooor
(28 suites), 1,596 for plutus-machine (22 suites), 707 for uplc (34 suites) and 284
for cardano-ledger-ts (78 suites). The README sessions, the source map demo and the
golden checks of both example contracts run in the Pebble repository's CI on Linux,
macOS and Windows.

## 9. Variance analysis

**Scope variance**: three pieces of work were not in the plan and were absorbed
within the milestone:

- the debugger and streaming profiler (`pebble debug`, `pebble profile` and their
  APIs, section 4), built on the source maps;
- trace removal with the traces kept in the map (section 2);
- the language work of 0.6.0, the integer `match` of 0.6.2, and the Plutus V3
  IR/UPLC optimization passes of 0.6.3 and 0.6.4 (section 6).

**Schedule variance**: none. The milestone window closes on 2026-12-31. The REPL
and the sourcemaps were released on 2026-11-20, and this report is dated
2026-12-11.

## 10. Plan for Q1 2027 (Milestone 4)

Milestone 4 deliverables, from the proposal:

1. **Reference documentation**: every language feature documented with at least
   one runnable example. The documentation site
   ([pluts.harmoniclabs.tech](https://pluts.harmoniclabs.tech)) has runnable
   examples on its prelude and standard library pages; they are extended to the
   language pages (syntax, types, contracts, state, testing), and the site's
   in-browser compiler moves to the current release. The REPL, the source maps
   and the debugger get their own pages.
2. **Three end-to-end tutorials**, each compiling, deploying to preprod and
   walking through the on-chain interaction: an escrow and a vesting schedule,
   starting from the two example contracts already executed on preprod, and a
   token minting policy.
3. **Onboarding guide** for TypeScript developers and for Solidity developers
   moving to Cardano and eUTxO.

Also planned for the quarter:

- **VS Code extension 0.6.0** on the Marketplace: the language server on
  `Compiler.check()`, failing tests shown at the line that failed, and a debugger
  that steps through a test or a saved evaluation forwards and backwards.

Carried over: evidence for Milestone 2's criterion 2 on preview and preprod once
they fork (both ran protocol version 11 on 2026-12-08); Dijkstra transactions and
Plutus V4 script contexts in buildooor; an entry for revision 2 of the UPLC-CAPE
`two_party_escrow` scenario; monthly updates.
