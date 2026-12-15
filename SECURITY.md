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

## Security Scope

semver-checks analyzes TypeScript declarations with ts-morph. It does not run the analyzed package, with one exception: dependency installs.

- **The CLI and the library API install a git ref's dependencies** in its temporary copy (`npm install --ignore-scripts`). That can run code from the ref. npm reads the ref's own `.npmrc`, which can name the program npm runs as `git` and re-enable git dependencies where npm disables them (npm 12). npm 10, which Node 20 and 22 bundle, also runs a git dependency's `prepare` script despite `--ignore-scripts` (npm 11.21 does not). Compare only refs you trust there. A GitHub Action that compares the base branch with the pull request's working tree installs only the base branch.
- **The MCP server does not install a git ref** unless the call sets `installDeps: true`, since its caller may be a model handed a ref somebody else wrote. Without it the result carries a `warnings` entry.
- **`--install-deps` / `installDeps`** installs on every side it names, including a local path and a published npm tarball, with the same caveat.

Published npm tarballs and local paths are not installed by default.

The other security surface is input resolution (`src/resolve/`): `git archive` and `npm pack` with validated ref and spec inputs, and the extraction of their archives. If you find a way to bypass that validation, to run code without an install, or to read outside the extracted tree, please report it.
