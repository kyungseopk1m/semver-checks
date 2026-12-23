# Security Policy

## Supported Versions

As a pre-1.0 project, only the latest minor release is actively supported with security fixes.

| Version      | Supported |
| ------------ | --------- |
| Latest minor | ✅        |
| Older minors | ❌        |

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

### Preferred: GitHub Private Vulnerability Reporting

Use GitHub's private reporting:

1. Go to the [Security tab](https://github.com/kyungseopk1m/semver-checks/security)
2. Click **"Report a vulnerability"**
3. Fill in the details

This creates a private advisory so we can coordinate a fix before public disclosure.

### Alternative: Email

Send **kks0919@kakao.com**:

- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Your contact information (optional)

## Response Timeline

- **Acknowledgment**: within 72 hours
- **Fix or mitigation**: target within 14 days, depending on complexity
- You will be notified when the issue is resolved and may be credited in the release notes

## Security scope

Install dependencies only for projects you trust. The analyzer inspects declarations statically, but npm can run code from a project during installation. A project's `.npmrc` can affect the programs npm invokes. Some npm versions can run a Git dependency's `prepare` step even with `--ignore-scripts`.

| Source | Default behavior | When installation is requested |
| --- | --- | --- |
| Local path | Read the existing project | Can write to the project directory |
| Git ref | Extract a temporary copy and install dependencies in the CLI, Action and library. MCP skips installation and returns a warning. | Install in the temporary copy |
| npm spec | Download and unpack the tarball in a temporary directory | Comparisons can install in that copy. npm snapshots inspect the tarball alone. |

For comparisons, `--install-deps` or `installDeps: true` applies to both sources. The installer runs `npm install --ignore-scripts` when `node_modules` is missing. It may also install `@types/node` when absent. In the library, set `installRefDeps: false` and leave `installDeps` off to skip Git installs.

### Automatic npm comparisons

Without an explicit entry or full install, the resolver can fetch up to 12 extra tarballs per side with `npm pack --ignore-scripts`. It starts at the root declaration selected for NodeNext imports and follows direct external re-exports, including nested dependencies pinned to plain `x.y.z` versions. It skips version ranges, prereleases, ordinary imports and re-exports reached only through relative files.

A failed fetch or a required thirteenth download stops the comparison. The CLI exits 2. A skipped dependency can leave names unresolved. See [how these findings are graded](docs/change-rules.md#unresolved-re-exports).

Please report issues involving source validation, archive extraction or unexpected code execution through the private channels above.
