# Accuracy and limitations

## Which gate to run

Use `--strict` to block changes with concrete evidence, such as a removed export or a call that now fails a type check. Use `--strict-review` when a reviewer can look at uncertain changes too. For a release that intentionally breaks compatibility, [check the declared bump](cli.md#declared-bumps).

A `proven` finding establishes a specific change in the analyzed declarations. It cannot tell you whether your application uses that API. A `heuristic` finding needs more context. For example, removing `T extends string` can widen a literal inside the result of a generic function. Compile the call your consumer actually makes.

## Fourth evaluation

We tested 60 release pairs from 20 packages outside the regression suites. We fixed the programs, compiler results and target APIs before running the analyzer. All 60 comparisons completed. Version 0.19.0 keeps every strict decision of the [first run](../scripts/gate/fourth/baseline.json) and adds one review alert. In yup 1.4.0 → 1.5.0 it now reads the interface half of `ObjectSchema`, whose method types changed.

| Gate | Detected breaks | Misses | Alerts on passing pairs | Correct passes | Accuracy | Precision | Recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Strict | 12 | 1 | 14 | 33 | 75.0% | 46.2% | 92.3% |
| Strict review | 13 | 0 | 23 | 24 | 61.7% | 36.1% | 100% |

**The missed break.** In tinypool 2.1.2 → 2.2.0, `Options.filename` gained `URL`. A nullish fallback still allows a URL through, so this function stops compiling. The change appeared as a review-only MAJOR.

```ts
import type { Options } from "tinypool";

export const file = (options: Options): string => options.filename ?? "";
```

**What each alert covered.** The table counts a release as flagged if any API triggers the gate. We also selected one failing API per broken pair and checked both its path and change kind. Strict matched 9 of 13 targets. Including review findings raised that to all 13. For example, lightningcss 1.32.0 → 1.33.0 fails strict on other APIs, while the kind change of `Rotate` that breaks our program is a review finding.

**Separate follow-up.** For 0.18.0 we wrote a new program for each of the 22 alerts on passing pairs. These programs are outside the published suite and the benchmark commands cannot reproduce this follow-up. The new programs reproduced failures on 13 of the 14 strict alerts and two of the eight remaining review alerts. Some programs implemented public interfaces or read values the original examples never used. The table retains the original labels. Selecting examples after seeing alerts would bias the estimate.

The sample favors recent minor releases and APIs whose declarations changed. We compiled 35 programs in 139 version and program combinations. Library diagnostics in tinypool and socket.io can affect inference. We counted only errors in the consumer programs. [Selection and reproduction](../scripts/gate/README.md#fourth-evaluation)

## Regression results

The first three suites cover 231 distinct release pairs. They informed development. A regression run checks that both decisions for each pair still match their saved values. A passing run can include known misses or false alarms.

| Consumer set | Pairs | Pairs with a new error | Strict alerts on broken pairs | Strict alerts on passing pairs | Review alerts on broken pairs | Review alerts on passing pairs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First | 111 | 43 | 43 | 0 | 43 | 11 |
| Second | 60 | 8 | 8 | 16 | 8 | 17 |
| Second, expanded | 60 | 23 | 23 | 1 | 23 | 2 |
| Third | 60 | 12 | 12 | 10 | 12 | 22 |
| Third, expanded | 60 | 22 | 22 | 0 | 22 | 12 |

Expanded rows reuse the same CLI output. The second suite adds 17 programs and the third adds 20. For example, the original unplugin program still compiled after 3.6.0. The [additional loader example](../scripts/gate/third/consumers/unplugin-source.ts) reads a parameter as a string. Its type changed to `string | Buffer`, so the same alert counts as a false alarm in the original set and a detection in the expanded set.

The [first run of the third suite](../scripts/gate/third/baseline.json) returned 57 decisions. Since 0.18.0 all 60 return one. Version 0.19.0 added review alerts to fp-ts 2.14.0 → 2.15.0 and 2.15.0 → 2.16.0. The package exports each module as a namespace, which earlier versions read as empty. The [benchmark guide](../scripts/gate/README.md) explains how to check coverage and reproduce the scores.

## Known limitations

| What to check | Why it matters |
| --- | --- |
| Runtime behavior | The analyzer reads TypeScript types. It cannot detect a change in side effects or returned values when the declarations stay the same. |
| Missing dependencies | Unresolved imports can hide changes. A dependency resolved on just one side can produce a review warning. Check both installations and stderr. |
| Entry points | The analyzer selects one declaration per entry. A package can expose different ESM, CommonJS or compiler-specific types. A package that ships separate `.d.ts` and `.d.mts` files reports a change once for each. New names that `declare module` adds to the entry file from another file are not listed. |
| Complex types | Equivalent type rewrites can trigger review. Changes to a private type that an export mentions by name, to `export import` aliases, deeply recursive types or truncated type guards can go undetected. So can an optional key dropped inside an index signature, `Record`, `Partial` or an intersection. |
| Classes and overloads | Changes to protected member types, source method overload order or constructors inherited through generic and mixin bases can be missed. So can a setter that narrows in a generic type or takes a function. |
| Inference | The analyzer tests a limited set of calls and type arguments. Different arguments or compiler settings can lead to different results. |
| Version literals | A numeric update to a complete readonly version record stays review-only. Consumers that pin a literal such as `const minor: 3 = version.minor` can still break. |

For a disputed result, compile the same small consumer twice with the same TypeScript version and settings. Change just the package version. Compare the diagnostic with the reported `symbolPath` and `kind`. [Report a reproducible case](../.github/CONTRIBUTING.md#reporting-a-problem).
