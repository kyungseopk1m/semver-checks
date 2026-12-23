# MCP server

## Setup

Start the server over stdio with `npx -y semver-checks --mcp`. For a client that uses an `mcpServers` configuration, use the following entry.

```json
{
  "mcpServers": {
    "semver-checks": {
      "command": "npx",
      "args": ["-y", "semver-checks", "--mcp"]
    }
  }
}
```

With Claude Code, run `claude mcp add semver-checks -- npx -y semver-checks --mcp`. For a local installation, point the client at the installed executable and pass only `--mcp`.

Relative paths and Git refs resolve from the server's working directory. Use absolute paths if the client starts the server elsewhere.

## Available tools

Both tools accept `entry` as a relative path, a comma-separated list or an array of paths. Source hints accept `path`, `git` (or `ref`) and `npm`.

**Git refs run without installed dependencies by default.** The result includes a `warnings` entry because external types may be missing. Set `installDeps: true` only for trusted inputs. It can modify local projects. See [installation behavior](../SECURITY.md#security-scope).

### semver_compare

```json
{ "old": "your-lib@latest", "new": ".", "declared": "auto", "maxChanges": 20 }
```

| Argument | Meaning |
| --- | --- |
| `old` | Required. A path, Git ref or npm spec. |
| `new` | Same forms as `old`. Defaults to `.`. |
| `oldAs`, `newAs` | Optional source hints. |
| `entry`, `installDeps` | Apply to both sides. Automatic npm comparison can fetch pinned re-exports. |
| `declared` | `auto`, `major`, `minor`, `patch` or `none`. Adds the [release verdict](cli.md#declared-bumps). |
| `maxChanges` | Nonnegative integer. Defaults to 50. Use 0 for a summary without findings. |

The [comparison report](api.md#compare-two-sources) includes `gate.strict` and `gate.strictReview`, each set to `pass` or `fail`. With `declared`, both fail on `mismatch` and only `strictReview` fails on `review`. An intentional break covered by the declared bump can pass both gates.

The list shows proven MAJORs first, then additions, then review-only MAJORs. If truncated, `omitted.count` tells you how many findings were left out. Set `maxChanges` to `omitted.total` to request all findings. The summary and gate results always cover the full comparison.

### semver_snapshot

```json
{ "path": "nanoid@5.0.9", "detail": true }
```

| Argument | Meaning |
| --- | --- |
| `path`, `pathAs` | Source and optional hint. Defaults to the current directory. |
| `entry` | Restrict extraction to the specified files. |
| `installDeps` | Opt in for paths and Git refs. npm snapshots read the tarball alone. |
| `detail` | Set to `true` for full symbol shapes. The default returns names and kinds. |
| `maxBytes` | Nonnegative integer. Defaults to 40000 UTF-8 bytes for symbol entries. |

A large symbol can be skipped while smaller ones still fit. Check `omitted` even when an entry appears empty. Raise the budget or narrow `entry` before concluding a symbol is missing. The budget excludes the surrounding response fields.

## Handling errors

Successful results include `structuredContent` and JSON text. Check `isError` before reading the report. A failed gate is a successful analysis.

- `error.code = "invalid_argument"` means the request needs correction, for example an empty source or an unknown argument.
- `error.code = "analysis_failed"` means the server could not complete the analysis. Check `error.message` for the missing package, unresolved ref or extraction error.
