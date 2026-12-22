# Contributing to Buoy

Thanks for your interest in contributing to Buoy! This document covers how to get started.

## Reporting Issues

- **Bugs**: Open an issue with steps to reproduce, expected vs actual behavior
- **Feature requests**: Open an issue describing the use case and proposed solution
- **Questions**: Use GitHub Discussions (if enabled) or open an issue

## Development Setup

```bash
# Clone the repo
git clone https://github.com/ahoybuoy/buoy.git
cd buoy

# Install dependencies (requires pnpm)
pnpm install

# Build all packages
pnpm build

# Run the CLI locally
node apps/cli/dist/bin.js show all
```

## Project Structure

```
buoy/
├── apps/
│   ├── cli/           # CLI application (@buoy-design/cli)
│   ├── apify-actor/   # Apify Actor + Streamable HTTP MCP server
│   └── ahoybuoy/      # Wrapper package for npx ahoybuoy
├── packages/
│   ├── core/          # Domain models & analysis (@buoy-design/core)
│   └── scanners/      # Source scanners (@buoy-design/scanners)
```

## Submitting Changes

1. Fork the repo
2. Create a branch (`git checkout -b feature/my-feature`)
3. Make your changes
4. Run the build (`pnpm build`)
5. **Update CHANGELOG.md** with your changes under `[Unreleased]`
6. Commit with a descriptive message
7. Push to your fork
8. Open a Pull Request

## Code Style

- We use Prettier for formatting: `pnpm format`
- TypeScript strict mode is enabled
- Keep changes focused - one feature/fix per PR

## Adding Framework Support

To add a new framework scanner:

1. Add scanner in `packages/scanners/src/git/`
2. Export from `packages/scanners/src/git/index.ts`
3. Add detection in `apps/cli/src/detect/project-detector.ts`
4. Wire up in CLI commands as needed

## Adding Drift Detection

To add a new drift type:

1. Add to `DriftTypeSchema` in `packages/core/src/models/drift.ts`
2. Add detection logic in `packages/core/src/analysis/semantic-diff.ts`

## Questions?

Open an issue or reach out. We're happy to help!
