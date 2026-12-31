[![npm version](https://img.shields.io/npm/v/semver-checks.svg)](https://www.npmjs.com/package/semver-checks)
[![CI](https://github.com/kyungseopk1m/semver-checks/actions/workflows/ci.yml/badge.svg)](https://github.com/kyungseopk1m/semver-checks/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%5E20.0.0%20%7C%7C%20%3E%3D22.0.0-green.svg)](https://nodejs.org/)
[![kyungseopk1m/semver-checks MCP server](https://glama.ai/mcp/servers/kyungseopk1m/semver-checks/badges/score.svg)](https://glama.ai/mcp/servers/kyungseopk1m/semver-checks)

# semver-checks

Compare two versions of a TypeScript package and see which public types changed. Run it before publishing to check whether the version you plan to ship covers the changes.

```sh
npx semver-checks compare pino@10.3.1 pino@10.4.0
```

For example, pino 10.4.0 stopped exporting `TimeFn` from its namespace. This line compiled with 10.3.1 and fails with TS2694 after the upgrade.

```ts
import pino from "pino";
const timestamp: pino.TimeFn = () => "";
```

The report identifies `TimeFn` as a removed export. You may also see diagnostics for types missing from the published tarballs. Check those warnings before relying on the result.

## Quick start

Use Node.js 20.x or Node.js 22 and above. Local projects need a `tsconfig.json`. Run these commands from the package directory.

```sh
npm install --save-dev semver-checks

# Compare the published latest version of this package with the working tree.
npx semver-checks

# Check the proposed version or changeset.
npx semver-checks compare --declared auto

# Compare two local projects and save the full report.
npx semver-checks compare ./old ./new --format json > report.json
```

The CLI reads the package name from `package.json` when you omit the old version. For an unpublished package, pass two paths or use a trusted Git ref. Git comparisons install dependencies in a temporary checkout by default. [See which inputs download or install packages](SECURITY.md#security-scope).

## Reading a report

The recommendation includes every finding. A single MAJOR produces `recommended: "major"`, even if the change needs review. Check `summary.majorProven` and `summary.majorReview` to see why.

| Goal | CLI option | Exit 1 when |
| --- | --- | --- |
| Inspect the report | No gate option | Never for a completed comparison |
| Block breaks backed by a rule or type check | `--strict` | At least one MAJOR is `proven` |
| Inspect every potential break before merging | `--strict-review` | Any MAJOR appears |
| Check a proposed release | `--declared auto` | The declared bump is too small for a proven break |

Exit 2 means the command could not give a verdict. See the [CLI reference](docs/cli.md) for combining options, using Git refs and selecting multiple entry points.

### Why a MAJOR can pass a release check

In 0.19.0, `ChangeKind` gained `class-became-abstract` and `class-abstract-member-added`. A consumer with a `Record<ChangeKind, string>` must add both keys. This is a breaking change. For a package below 1.0 the release check requires a minor bump, so 0.18.0 → 0.19.0 passes. The [changelog](CHANGELOG.md) lists the upgrade steps.

## CI integration

### GitHub Action

Replace `your-package` with the name on npm. Use a published action tag. The action runs the corresponding npm version by default.

```yaml
name: Check public types
on: pull_request
permissions:
  contents: read
jobs:
  types:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npm ci
      - uses: kyungseopk1m/semver-checks@v0.19.0
        with:
          old: "your-package@latest"
          strict: "true"
```

For release pull requests, replace `strict: "true"` with `declared: "auto"`. This lets an intentional break pass when the release declares a sufficient bump. The action requires `old` and defaults `new` to the working tree.

The [workflow example](examples/github-actions.yml) includes an optional PR comment. It edits the token owner’s latest comment, which can overwrite a comment from another workflow. The [action inputs](action.yml) cover output formats, source selection and version overrides.

## Accuracy

On 60 release pairs from 20 new packages, `--strict` flagged 12 of the 13 pairs that broke a test program. It also flagged 14 pairs whose original programs still compiled.

A flag can concern a different API from the one your application uses. Check the reported symbol and compile your consumers. Runtime behavior is outside the scope of a declaration comparison.

[Results and limitations](docs/accuracy.md) · [Reproduce the benchmarks](scripts/gate/README.md)

## Programmatic API

```ts
import { compare } from "semver-checks";

const report = await compare({
  oldSource: { type: "npm", spec: "your-package@latest" },
  newSource: { type: "path", path: "." },
  declared: "auto",
});

console.log(report.declaration?.verdict);
for (const change of report.changes) {
  console.log(change.symbolPath, change.kind, change.confidence);
}
```

Use `extract` and `diff` to compare saved snapshots. Use `compare` when you need npm resolution or a release verdict. [API reference](docs/api.md)

## Reference

- [CLI](docs/cli.md) — source selection, output formats and exit codes
- [Change rules](docs/change-rules.md) — what each finding means
- [MCP server](docs/mcp.md) — setup, arguments and response limits
- [Security policy](SECURITY.md) — dependency installs and reporting issues
- [Contributing](.github/CONTRIBUTING.md) — tests, fixtures and release checks

## License

MIT. See [LICENSE](LICENSE).

## Author

Kyungseop Kim — [@kyungseopk1m](https://github.com/kyungseopk1m)
