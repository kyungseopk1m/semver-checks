# CLI reference

## Compare

```sh
semver-checks compare [old] [new] [options]
```

Running `semver-checks` alone runs `compare`. The CLI reads the package name from the current directory's `package.json` and compares its npm `latest` release with `.`. Supply `old` explicitly for private or unpublished projects. With one argument, `new` still defaults to `.`.

```sh
semver-checks compare pino@10.3.1 pino@10.4.0 --format json
semver-checks compare ./old ./new --strict
semver-checks compare v1.0.0 HEAD --entry src/index.ts
semver-checks compare core@1.0.0 . --old-as ref
```

| Option | Effect |
| --- | --- |
| `-e, --entry <path>` | Use the same relative path on each side. Repeat the flag or comma-separate paths. |
| `-f, --format <type>` | `text` (default), `json`, `markdown` or `github` |
| `-s, --strict` | Fail on proven MAJORs. |
| `--strict-review` | Fail on any MAJOR. With `--declared`, fail on `review` and `mismatch`. |
| `--declared <bump>` | Grade a release using `auto`, `major`, `minor`, `patch` or `none`. Takes precedence over `--strict`. |
| `--install-deps` | Request dependency installation on both sides. Can modify a local project. |
| `--old-as <kind>`, `--new-as <kind>` | Force `path`, `git` (alias `ref`) or `npm`. |

Use `--` before positional arguments that start with a dash. For an explicit boolean, use `--strict=true` or `--strict=false`.

### Sources and entry points

- **Path.** An existing path wins over an npm-looking name or a Git ref. Local projects need a `tsconfig.json`. Install dependencies first if the public API relies on external types.
- **npm.** Use `name@version`, a range or a common tag such as `latest`. Force uncommon tags with `npm:name@tag`. Packages are unpacked in temporary directories. The resolver supplies a TypeScript configuration when missing.
- **Git.** A plain name such as `main` resolves against the current repository. Use `--old-as ref` for a tag that looks like an npm version. The CLI installs dependencies in the extracted copy. Only use trusted refs. See [installation behavior](../SECURITY.md#security-scope).

Automatic selection reads the package's `exports` map, including resolvable subpaths. The resolver considers declared type targets, the root `types` or `typings` field and conventional files such as `src/index.ts`, `index.ts` and `index.d.ts`. A subpath-only map has no implicit root. Only one declaration surface is selected per entry. Check the snapshot if CommonJS and ESM expose different types.

A single explicit entry uses the root key `.`. Multiple explicit entries use their relative paths as keys.

```sh
semver-checks compare ./old ./new -e src/index.ts -e src/utils.ts
semver-checks compare ./old ./new --entry src/index.ts,src/utils.ts
```

An explicit entry bypasses automatic npm re-export downloads and the published-root checks. For changes to the package layout, compare the published versions without `--entry`.

### Output and exit codes

Use `json` for the [full report](api.md#compare-two-sources), `markdown` for a PR comment or job summary, and `github` for workflow error and warning annotations. Annotations identify symbols without file or line coordinates. Formatting alone does not fail a comparison.

| Exit | Meaning |
| --- | --- |
| 0 | Comparison completed and any requested gate passed. Without a gate, even a MAJOR exits 0. |
| 1 | Comparison completed and the requested gate failed. |
| 2 | No verdict. Check arguments, source resolution, dependencies and extraction diagnostics on stderr. |

An empty or entirely opaque API normally causes exit 2. When comparing two npm releases of the same package, the analyzer can establish that a previously usable root lost its declarations. That produces an [entry point finding](change-rules.md#published-declarations-and-re-exports).

## Declared bumps

```sh
semver-checks compare your-package@latest . --declared auto --format markdown
```

`auto` takes the highest release type naming the new package in `.changeset/*.md` or `.changeset/pre/*.md`. It reads the usual single-line frontmatter entries. Check warnings for skipped entries. It does not simulate fixed or linked groups, ignored packages or dependent package bumps.

If no changeset names the package, the tool compares the two `package.json` versions. It exits 2 if the version goes backwards or only a prerelease label changes, for example `1.0.0-rc.1` → `1.0.0`. You can supply the intended bump directly, for example `--declared minor`.

The verdict compares the declaration against two thresholds. Proven breaks determine `required`. All changes contribute to `suggested`.

| Verdict | Example for a package at 1.0 or later | Exit | With `--strict-review` |
| --- | --- | ---: | ---: |
| `ok` | Declared major covers a proven break | 0 | 0 |
| `review` | Declared patch, new export or review-only MAJOR, no proven break | 0 | 1 |
| `mismatch` | Declared minor, proven break | 1 | 1 |

The check uses the old package version when available. For 0.x, a break requires a minor bump, including for 0.0.x. A suggested minor becomes a patch. Both `none` and `patch` satisfy a patch threshold. The report's top-level `recommended` field still reflects the unadjusted severity.

## Snapshot

```sh
semver-checks snapshot [path] [options]
semver-checks snapshot . --entry src/index.ts
semver-checks snapshot --ref v1.0.0
semver-checks snapshot --npm nanoid@5.0.9
```

The default path is `.`. Choose a local path, `-r, --ref <ref>` or `--npm <spec>`. Use `-e, --entry` as for comparison. A successful command writes an API snapshot as JSON. An unusable surface exits 2.

For snapshots, `--install-deps` applies to local paths. Git refs already install by default. npm snapshots inspect the tarball alone, so they may show fewer re-exported symbols than an automatic npm comparison.

## Diagnostics

TypeScript diagnostics can accompany a completed comparison. Review unresolved imports and the selected entry before interpreting a clean result. For a timeout or heap limit error, try a narrower entry first.

| Setting | Effect |
| --- | --- |
| `SEMVER_CHECKS_VERBOSE=1` | Print additional diagnostics for extraction, skipped symbols and dependency installs. |
| `SEMVER_CHECKS_EXTRACT_TIMEOUT` | Extraction timeout per side in seconds. Defaults to 600 for an unset or invalid value. |
| `--mcp` | Start the [MCP server](mcp.md) over stdio. |
