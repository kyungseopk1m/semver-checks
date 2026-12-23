# Release pair benchmarks

Run commands from the repository root after `npm ci`. For the latest scores and their interpretation, see [Accuracy and limitations](../../docs/accuracy.md).

## Check the fixtures offline

```sh
npm run gate:check
```

This checks frozen inputs, labels, package separation and scoring logic. It does not run the analyzer on npm releases.

## Compare the published packages

Each command builds the local CLI and downloads packages from npm. Run them sequentially because they rebuild the same output directory. The examples use a POSIX shell.

```sh
work=$(mktemp -d)
npm run gate:regression -- "$work/regression.json"
npm run gate:holdout -- "$work/holdout.json"
npm run gate:third -- "$work/third.json"
npm run gate:fourth -- "$work/fourth.json"
```

| Command | Pairs | Expected decisions |
| --- | ---: | --- |
| `gate:regression` | 111 | [Frozen labels and expected decisions](verdicts.json) |
| `gate:holdout` | 60 | [Second suite](holdout/decisions.json), now used for regression |
| `gate:third` | 60 | [Third suite](third/decisions.json), separate from its [first run](third/baseline.json) |
| `gate:fourth` | 60 | Compare the report with the [first run](fourth/baseline.json) manually. This command does not enforce matching decisions. |

The first three commands exit 1 on any changed strict or review decision, even when totals stay the same. All four exit 2 for unanswered pairs. Inspect the saved report before rerunning. The score excludes unanswered pairs, so always report `scored` and `unanswered`.

## Audit the reported API

The audit reads saved CLI results and runs offline. Use the same `work` directory as above.

```sh
for suite in regression holdout third fourth
do
  npm run gate:audit -- "$work/$suite.json" "$work/$suite-audit.json"
done
```

Each broken pair has one target, chosen from a consumer diagnostic. A match requires both the exact symbol path, including any subpath prefix, and the change kind. The audit distinguishes `proven`, `review`, `nonmajor`, `absent` and `unanswered`. A different API can trigger the gate and leave the selected target unmatched.

The second and third audits return two scorecards apiece. The expanded scorecards use [17 additional programs](holdout/additional.json) and [20 additional programs](third/additional.json) chosen after examining findings. The release pairs and CLI observations stay fixed.

## Recompile the consumers

This optional step checks the TypeScript labels for suites two through four. It installs each version in a dedicated directory with lifecycle scripts disabled. Use a fresh workspace or restore the relevant per-version npm locks under `$work/deps` before starting. Without the original locks, transitive dependency versions may differ.

```sh
node scripts/gate/holdout/oracle.mjs "$work/deps" "$work/second-labels.json"
node scripts/gate/holdout/oracle.mjs "$work/deps" "$work/second-expanded.json" --expanded
node scripts/gate/holdout/oracle.mjs "$work/deps" "$work/third-labels.json" --third
node scripts/gate/holdout/oracle.mjs "$work/deps" "$work/third-expanded.json" --third-expanded
node scripts/gate/holdout/oracle.mjs "$work/deps" "$work/fourth-labels.json" --fourth
```

The compiler is TypeScript 5.9.3 with strict checking, ES2022, NodeNext, ESM and `@types/node` 26.6.12. An old consumer must compile without consumer errors. A new error in any selected program marks the pair broken. The runner records library diagnostics separately.

Check that `invalid` is empty. Compare `sha256` and `cases` with the suite's `verdicts.json` or `expanded-verdicts.json`. Check the lock hashes in `observations` when reproducing a previous run. Keep candidate results outside the repository. Investigate differences before changing an expectation.

## Fourth evaluation

The four suites use distinct package names. They may share transitive dependencies. For the fourth suite we chose 20 packages and three adjacent stable release pairs per package within the latest stable major at selection time. We preferred recent minor transitions and filled remaining slots with patches, giving 56 minor and four patch transitions.

We inspected declaration changes to write 20 base consumers and 15 targeted programs. We fixed the [pairs](fourth/corpus.json), [compiler labels](fourth/verdicts.json) and [targets](fourth/targets.json) before running the analyzer. Keep the first measurements intact. Record later consumer experiments separately.
