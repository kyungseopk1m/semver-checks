# TypeScript API

The package exports `compare`, `extract` and `diff` through ESM and CommonJS. Use `import { compare } from "semver-checks"` or `const { compare } = require("semver-checks")`.

## Compare two sources

```ts
import { compare, type CompareOptions } from "semver-checks";

const options: CompareOptions = {
  oldSource: { type: "path", path: "./old" },
  newSource: { type: "path", path: "./new" },
  declared: "minor",
};
const report = await compare(options);
const needsReview = report.changes.filter(
  c => c.severity === "major" && c.confidence === "heuristic"
);
console.log(report.recommended, report.declaration?.verdict, needsReview);
```

Both sources are required. Use a `SourceRef` for each.

| Source | Example |
| --- | --- |
| Project directory | `{ type: "path", path: "./packages/core" }` |
| Git ref | `{ type: "git", ref: "v1.2.0", cwd: "./repo" }` (`cwd` is optional) |
| Published package | `{ type: "npm", spec: "@scope/core@1.2.0" }` |

| Optional field | Behavior |
| --- | --- |
| `entry` | A relative file path or array of paths, applied to both projects. Overrides automatic entry selection. |
| `installRefDeps` | Defaults to `true`. Set to `false` to skip installing dependencies from Git refs. |
| `installDeps` | Defaults to `false`. Setting it to `true` requests installation on both sides, including refs even if `installRefDeps` is false. [Installation risks](../SECURITY.md#security-scope) |
| `declared` | `"auto"`, `"none"`, `"patch"`, `"minor"` or `"major"`. Adds a [release verdict](cli.md#declared-bumps). |

`compare` resolves to a `SemverReport` even when the verdict is `mismatch`. It rejects on analysis failures or when an automatic declaration cannot be determined.

- `recommended` is the highest severity, defaulting to `patch`. It does not adjust for a pre-1.0 version.
- `changes` contains `ApiChange` records with `kind`, `severity`, `symbolPath`, `message` and optional `confidence`, `oldValue` and `newValue`. A path like `./utils#parse` identifies a subpath export.
- `summary` counts findings by severity. `majorProven + majorReview` equals `major`. One changed signature can produce several findings.
- `declaration`, when requested, includes `declared`, `source`, `required`, `suggested` and `verdict`. The library leaves process exit codes to the caller.

## Compare snapshots

```ts
import { extract, diff } from "semver-checks";

const before = await extract({ projectPath: "./old" });
const after = await extract({ projectPath: "./new" });
for (const [entry, symbols] of Object.entries(after.entrypoints)) {
  console.log(entry, Object.keys(symbols));
}
const report = diff(before, after);
console.log(report.summary.majorProven);
```

`extract` opens a local TypeScript project. The optional `entry` accepts the same paths as `compare`. A package can have subpaths without a root (`.`). Save the whole `ApiSnapshot` if you plan to compare it later. It can include `reexports` metadata used to distinguish unresolved dependencies from removed names. A name exported as both a type and a value has two keys, `Foo` and `typeof Foo`.

`diff` is synchronous. It compares the supplied snapshots without resolving sources, checking whether they contain a usable API, or inspecting the published package layout. Regenerate both snapshots with the same analyzer version for reproducible results.

## Upgrading to 0.19.0

If you switch exhaustively on `ChangeKind` or map every kind to a label, add `class-became-abstract` and `class-abstract-member-added`. Check the [rule table](change-rules.md) for the meaning of each kind. The same kind can carry different severities, so use the reported `severity` and `confidence` for policy decisions.
