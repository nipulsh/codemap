# Contributing to CodeMap

Thanks for contributing. This guide covers the shortest path from clone to a useful pull request.

## Ways to help

- Report bugs and reproduce issues
- Suggest features with a clear user story
- Improve documentation under `docs/` and the root README
- Fix bugs or add features with tests
- Review PRs and verify Extension Development Host behavior

## Prerequisites

- Node.js 18+
- npm
- Visual Studio Code 1.85+ (recommended for F5 debugging)

## Getting started

```bash
git clone https://github.com/nipulsh/codemap.git
cd codemap
npm install
npm run compile
```

Create a branch:

```bash
git checkout -b feature-or-fix-name
```

Press **F5** to open the Extension Development Host, then run **CodeMap: Open Architecture**.

## Development scripts

| Script | Purpose |
|--------|---------|
| `npm run compile` | Bundle extension, worker, webview |
| `npm run watch` | Rebuild on change |
| `npm run typecheck` | `tsc` for extension + webview |
| `npm run test:unit` | Unit / fixture tests |
| `npm run lint` | ESLint |
| `npm run test:vscode` | End-to-end tests in a real VS Code (`npm test` runs a stale scaffold; see docs/14 § Known gaps) |

## Packaging and publishing

```powershell
npx --yes @vscode/vsce package --no-dependencies --out codemap-trace-0.1.0.vsix   # builds the .vsix (runs `npm run compile` first)
code --install-extension codemap-trace-0.1.0.vsix        # try it in a normal VS Code window
npx @vscode/vsce login nipulsh                     # once: paste a PAT (Marketplace > Manage scope, "All accessible organizations")
npx @vscode/vsce publish --packagePath codemap-trace-0.1.0.vsix   # publish the file you built; or: publish patch | minor
```

Create the publisher first at https://marketplace.visualstudio.com/manage (the ID must match `publisher` in `package.json` and cannot be changed later). You can also upload the `.vsix` by hand on that page.

Authentication: the [VS Code publishing docs](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) mark PATs "Not Recommended" and retire global Azure DevOps PATs on **2027-01-27**. A PAT is the only documented local route until then. The replacements are documented for CI only: `vsce publish --azure-credential` from Azure Pipelines (Entra ID workload identity), or `vsce publish --oidc` from GitHub Actions (Marketplace Trusted Publishing policy, vsce 4.x, Node 22; no stored secret). Nothing here is verified end to end yet.

The extension is two esbuild bundles plus the webview, so `node_modules` is not shipped; what goes into the package is decided by `.vscodeignore` and the `icon` in `package.json` (`resources/icon.png`, 128x128). After changing either, run `vsce package` and check the file list it prints (13 files, about 4.4 MB at 0.1.0). README images are relative paths: vsce rewrites them to GitHub URLs, so they must be pushed. Never publish with a token that was pasted into a chat or a file.

## Project layout (short)

| Path | Role |
|------|------|
| `src/extension/` | Activation, panel, message bus |
| `src/explorer/` | Lazy expand / collapse / patches |
| `src/parser/` | Worker pool + AST extraction |
| `src/cache/` | Folder / file / function / disk caches |
| `shared/` | Zod graph + message contracts |
| `src/webview/` | React Flow UI |
| `docs/` | Internal architecture docs |

Start with [docs/README.md](docs/README.md) if you are new to the codebase. Treat `shared/messages.ts` and `shared/graph.ts` as the contract — update schemas before host or webview behavior.

## Code style

- TypeScript strict mode; match existing naming
- Prefer small, focused functions
- JSDoc public APIs you introduce
- Add or extend unit tests under `tests/` for parser, protocol, and graph behavior
- Do not commit secrets or local cache directories

## Pull requests

1. Run `npm run typecheck`, `npm run lint`, and `npm run test:unit` locally
2. Update docs when behavior or architecture changes
3. Describe **why** in the PR body; link related issues
4. Keep PRs focused — one concern per PR when practical

### Commit messages

Prefer short, imperative summaries:

- `add disk-backed FileCache persistence`
- `fix call edge rewiring when target expands`
- `docs: align storage docs with FileSystemDiskCache`

## Reporting issues

Include:

- OS and VS Code version
- Steps to reproduce
- Expected vs actual behavior
- Relevant Output / Extension Host logs
- Screenshots of the graph when useful

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
