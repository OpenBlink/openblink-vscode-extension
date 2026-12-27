# Contributing

Thank you for your interest in contributing to the OpenBlink VSCode Extension!

## Development Environment Setup

### Prerequisites

- Node.js 24.15.0 or newer within the Node.js 24 LTS line (CI uses Node.js 24)
- VS Code 1.123.0+
- Git

### Setup

```bash
# Clone with submodules (vendor/emsdk, vendor/mruby)
git clone --recursive https://github.com/OpenBlink/openblink-vscode-extension.git
cd openblink-vscode-extension

# Or initialize submodules in an existing clone
git submodule update --init --recursive

npm install
```

### Development Workflow

```bash
# Watch mode (recompile on changes)
npm run watch

# In VS Code: press F5 to launch Extension Development Host
```

### Building

```bash
npm run compile      # Production build
npm run package      # Create .vsix file
```

### Linting

The project uses TypeScript 7.1 and runs Oxlint with type-aware rules.

```bash
npm run lint
```

### Testing

```bash
npm test
```

The Electron tests use the stable VS Code version pinned in `.vscode-test.mjs`.
To move to the latest stable release, update `version` there from the
[VS Code release list](https://github.com/microsoft/vscode/releases) and run the
tests. The CI cache key changes with the config; confirm the Linux, macOS, and
Windows jobs each launch that version. This is a test pin, not a change to
`engines.vscode`.

### Manual Testing with F5

1. Press **F5** in VS Code / Windsurf to launch the Extension Development Host
2. In the new window, open any folder containing `.rb` files
3. Open a `.rb` file and press `Ctrl+S` / `Cmd+S`
4. The active `.rb` file is compiled and (if a device is connected) transferred via BLE
5. Check the **OpenBlink** Output Channel for `[COMPILE]`, `[TRANSFER]`, and `[DEVICE]` messages

## Project Structure

```
src/
├── extension.ts        # Entry point — commands, saved-device persistence, config listener
├── compiler.ts         # mrbc WASM compiler (MODULARIZE), diagnostic parsing
├── ble-manager.ts      # BLE scan/connect, MTU negotiation with floor guard, auto-reconnect
├── protocol.ts         # OpenBlink BLE protocol (D/P/L/R), input validation, CRC16
├── board-manager.ts    # Board configurations with runtime JSON validation
├── ui-manager.ts       # Output Channel, Status Bar, Diagnostics, TreeView providers
│                       #   (Tasks, DeviceInfo, Metrics, Devices, BoardReference, McpStatus)
├── mcp-bridge.ts       # File-based IPC between extension and MCP server
├── mcp-server.ts       # Standalone stdio MCP server (5 tools for AI agents)
└── types.ts            # Shared type definitions, BLE constants, SavedDevice
```

## Building mrbc WASM (Optional)

Only needed if you want to rebuild the WASM compiler from source.
Requires additional prerequisites: Python 3, Make, Ruby.

```bash
make setup-emsdk                      # Install Emscripten 7.0.1 (once)
source vendor/emsdk/emsdk_env.sh      # Activate Emscripten
make                                  # Build mrbc.js + mrbc.wasm
```

The `make` command automatically checks for `emcc`, `ruby`, and `rake` before building.
The mruby cross-compilation settings are in `mruby_build_config.rb`.
See [Build System](build-system.md) for details.

## Code Style

- TypeScript with strict mode
- All user-facing strings must use `l10n.t()` for localization
- Source code comments in English
- Output Channel uses structured prefixes: `[COMPILE]`, `[TRANSFER]`, `[DEVICE]`, `[BLE]`, `[SYSTEM]`
- **Input validation**: Public API functions must validate parameters at entry (range, type, empty checks) and throw descriptive errors
- **Error handling**: Prefer user-visible `showErrorMessage` over silent log-only failures for actionable errors
- **Constants**: Timeouts and protocol limits must be defined in `BLE_CONSTANTS` (`types.ts`), not hard-coded as magic numbers
- **Resource cleanup**: `dispose()` methods must release all resources (timers, listeners, BLE connections)

## Security

- Never commit secrets (API keys, tokens, credentials)
- Validate all external input — BLE data, file content, user-provided configuration
- Use `Buffer.readUInt16LE()` / `Buffer.readUInt8()` for binary parsing instead of manual bit-shifting
- Sanitize file paths against path traversal when constructing from user input
- Run `npm audit` regularly and review [SECURITY.md](../SECURITY.md) for known dependency issues

## Releasing

Releases are automated via GitHub Actions. Pushing a version tag triggers the workflow, which builds **platform-specific VSIX files** and publishes them to all distribution channels.

### Prerequisites

The publishing workflow accepts both tokens as repository secrets or as
secrets in the GitHub `production` environment. Keep the current repository
secrets until the next rotation, then move both to `production` and remove the
repository-level entries.

- `AZURE_PAT` — Azure DevOps Personal Access Token with **Marketplace > Manage** scope, exposed to `vsce` as `VSCE_PAT`
- `OPEN_VSX_PAT` — Open VSX access token, exposed to `ovsx` as `OVSX_PAT`

### Steps

1. Update `version` in `package.json`
2. Update `CHANGELOG.md` with the new version's changes
3. Commit and push to `main`
4. Tag and push:

```bash
git tag v<VERSION>
git push origin v<VERSION>
```

### Release Pipeline

After the release commit is on `main` and its CI is green, push an unsigned
`v*` tag matching the version in `package.json`. The
`production` environment must require reviewers, disable administrator
bypass, and allow only the `v*` deployment tag policy.

The release workflow (`.github/workflows/release.yml`) runs a 6-job pipeline:

1. **`validate`** — Checks the tag, version, main ancestry, and production approval policy.
2. **`lint-and-test`** — Runs ESLint, TypeScript typecheck, webpack build, test compilation, and the VS Code integration test suite.
3. **`build-wasm`** — Builds mrbc WASM from source (Emscripten + Ruby).
4. **`build`** (matrix ×7) — Runs `npm ci` on each OS to compile native BLE bindings, then `vsce package --target <platform>` to create platform-specific VSIXs:
   - `darwin-arm64` (macOS Apple Silicon)
   - `darwin-x64` (macOS Intel)
   - `win32-x64` (Windows x64)
   - `win32-arm64` (Windows ARM64)
   - `linux-x64` (Linux x64)
   - `linux-arm64` (Linux ARM64)
   - `linux-armhf` (Linux ARM hard-float, best-effort cross-build)
5. **`validate-vsix`** — Checks archive integrity, metadata, the extension entry point, and WASM assets before approval. It checks the native binding's binary format for every target except armhf; it does not verify binding architecture or loadability.
6. **`publish`** — After approval, rechecks the policy and automatically publishes to:
   - **VS Code Marketplace** (`vsce publish --packagePath vsix/*.vsix`)
   - **Open VSX** (per-file loop)
   - **GitHub Release** (all verified VSIX files attached; refuses to modify any existing Release for the tag)

Marketplace/Open VSX publish failures are non-fatal warnings. If validation and attestation succeed, the GitHub Release is still created so VSIX files are available for manual download.

Use **Re-run all jobs** to retry store warnings. The store steps run before
the existing GitHub Release blocks the final step; check the individual
store results in the run summary.

If the GitHub Release for the tag is still a draft, delete the draft even if
it already contains some assets. Keep the Git tag and use **Re-run failed jobs**.
If the Release is already published, do not modify it or rerun the failed
publication job. Verify the release assets and any published checksums. If
the Release is broken, publish a new patch version.

Packaging and publishing share the versions in `.github/publish-tools/package-lock.json`.
To update them, run `npm install --save-exact --ignore-scripts --prefix .github/publish-tools @vscode/vsce@<version> ovsx@<version>` and commit both manifests.

Before tagging a release, use a Node.js version listed in Prerequisites to
verify packaging with the locked toolchain on the target platform. These
commands create a local VSIX without publishing it:

```bash
npm run compile
npm ci --ignore-scripts --prefix .github/publish-tools
.github/publish-tools/node_modules/.bin/vsce package --target darwin-arm64  # or other target
```

### User Experience

End users do not need to be aware of the platform-specific packaging. VS Code Marketplace and Open VSX automatically serve the correct VSIX for the user's platform. For manual installation from GitHub Releases, users should select the file matching their platform.

See [Build System — Platform-Specific VSIX Packaging](build-system.md#platform-specific-vsix-packaging) for technical details.

Local VSIX builds are for verification, not for publishing around the
production gate.

## Adding a New Board

See [Board Configuration](board-configuration.md).

## Adding Translations

See [Internationalization](i18n.md).

## Code Review Reference

The [Code Review Checklist](code-review-checklist.md) is an optional reference document. Use it when:

- You want a comprehensive self-review checklist before submitting a PR
- Requesting AI-assisted code review (providing structured context to AI agents)
- Deep-diving into specific areas like security or cross-platform compatibility

Contributions of all sizes are welcome — no need to go through the entire checklist for small fixes or documentation updates.
