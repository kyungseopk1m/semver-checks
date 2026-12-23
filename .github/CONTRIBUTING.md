# Contributing to semver-checks

Please read the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues through the [security policy](../SECURITY.md).

## Reporting a problem

For a [bug report](ISSUE_TEMPLATE/bug.yml), include the command, package versions, output and expected result. For a missed break or unexpected warning, a small TypeScript consumer that you compiled against both versions is particularly useful. Include the compiler version and relevant settings. Remove private paths and credentials from logs.

For a [new rule](ISSUE_TEMPLATE/feature_request.yml), show which previously valid code would stop compiling and a similar change that should still pass.

## Development

Use Node.js 20.x or Node.js 22 and above. From the repository root, run the following checks.

```sh
npm ci
npm test
npm run typecheck
npm run gate:check
npm run build
npm run smoke
npm run check
```

The build uses Bash. Run it before `smoke` and `check` so they inspect current package output. To include the live npm tests, run `SEMVER_CHECKS_NETWORK_TESTS=1 npm test` in a POSIX shell.

## Changing a detection rule

1. Reproduce the case with a failing test. For a fixture pair, put an `index.ts` in each of `__test__/fixtures/<case>/old` and `new`. Use `compareFixture` in [classify.test.ts](../__test__/classify.test.ts). Add a project-specific `tsconfig.json` when compiler settings matter.
2. Inspect the extracted symbols. Capture new evidence in [src/extract](../src/extract) and compare snapshots in [src/classify](../src/classify). Keep new snapshot fields optional so older snapshots still work.
3. Assert the symbol path, change kind, severity and confidence. Include a compatible control. When a change affects inference, compile a consumer against both declarations.
4. If adding a public `ChangeKind`, update [src/types.ts](../src/types.ts), the [rule reference](../docs/change-rules.md) and the changelog. Call out any impact on exhaustive switches.
5. For changes to gate decisions, run the affected [release benchmarks](../scripts/gate/README.md). Explain individual changes. Keep the original consumer labels and first-run measurements intact.

## Pull requests

Describe the behavior before and after the change, how you tested it and any checks you skipped. Put user-visible changes in [CHANGELOG.md](../CHANGELOG.md) under `[Unreleased]`, creating the section if needed. Update the relevant reference page. Reserve the README for changes to the main workflow.

## License

Contributions are licensed under the [MIT License](../LICENSE).
