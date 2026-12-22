# Buoy Design Drift Auditor

Catch design-system drift in a public GitHub repository — hardcoded colors, off-scale spacing, missing tokens — and get the token or component to use instead.

This Actor runs **Buoy's real drift engine** (`@buoy-design/core`, scanners, and the same analysis pipeline as the Buoy CLI). It is not a single-URL brand extractor. Brand scrapers read one marketing page and list the colors and fonts they see. Buoy reads the **code**: components, stylesheets, token files, and Tailwind classes, then reports where the implementation left the design system.

Use it from Apify Console, the API, schedules, n8n, Make, or Zapier. In Standby / Server mode it also speaks **MCP over Streamable HTTP** at `/mcp`, so Claude, Cursor, and other MCP clients can audit a repo or a snippet as a tool call.

Full PR CI, edit-time MCP, and git hooks live at **[buoy.design](https://buoy.design)**.

## What you get

- A health score and severity summary
- Structured drift items (file, line, current value, suggested token)
- Fix suggestions from Buoy's token matcher
- Optional **monitorKey** / **diffMode** so a daily schedule can flag newly introduced drift
- MCP tools: `audit_github_repo`, `audit_code_snippet`, `list_drift_rules`, `suggest_token_for_value`

## Safety

The Actor **shallow-clones** (`git clone --depth 1`) a public `https://github.com/...` URL into a temp directory, scans the files, writes the dataset, and deletes the checkout.

It does **not**:

- accept HTTP, SSH, `file://`, localhost, or non-GitHub hosts
- follow `subpath` values that contain `..` or absolute paths
- follow symlinks or token-file globs that resolve outside the clone root (`realpath` containment)
- run `npm install` / `pnpm install` on the target repository
- import or execute `buoy.config.js` / `.mjs` / `.ts` from the target repository
- pass Actor secrets such as `APIFY_TOKEN` into `git` child processes

Only YAML/JSON Buoy config is read, and config files larger than 64 KB are rejected. Figma and Storybook remote sources stay off. Standby HTTP bodies are capped at 1 MiB (`413` when exceeded). MCP `code` and `tokens` inputs are capped at 256 KB.

## Input

| Field           | Description                                                       |
| --------------- | ----------------------------------------------------------------- |
| `repositoryUrl` | Public GitHub HTTPS URL (required)                                |
| `ref`           | Optional branch or tag                                            |
| `subpath`       | Optional directory inside the repo                                |
| `maxFiles`      | Cap on scannable source files (default 4000)                      |
| `includeFixes`  | Include fix suggestions (default true)                            |
| `monitorKey`    | Stable key for scheduled comparisons                              |
| `diffMode`      | Dataset drift items are only **new** findings vs the previous run |
| `config`        | Optional Buoy config JSON overrides                               |
| `tokens`        | Optional inline token JSON                                        |

### Example input

```json
{
  "repositoryUrl": "https://github.com/owner/design-app",
  "ref": "main",
  "subpath": "apps/web",
  "includeFixes": true,
  "monitorKey": "design-app-main",
  "diffMode": true
}
```

### Example dataset summary

```json
{
  "type": "summary",
  "repositoryUrl": "https://github.com/owner/design-app",
  "score": 72,
  "tier": "Fair",
  "total": 18,
  "hardcodedValues": 14,
  "critical": 0,
  "warning": 12,
  "info": 6,
  "fixable": 11
}
```

Each finding is a `type: "drift"` item; each suggestion is a `type: "fix"` item. The full payload is also stored as `OUTPUT` in the default key-value store. Monitor diffs use the named key-value store `buoy-design-drift-monitor` so scheduled comparisons persist across Actor runs.

## MCP (Standby / Server mode)

Enable the Actor's server interface. The MCP endpoint is:

```
https://<your-actor-standby-url>/mcp
```

Send `Authorization: Bearer <APIFY_TOKEN>`. Health checks: `GET /health` and `GET /` (Apify readiness probe uses `x-apify-container-server-readiness-probe`).

### Claude Desktop / Claude Code

```json
{
  "mcpServers": {
    "buoy-apify": {
      "url": "https://<your-actor-standby-url>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_APIFY_API_TOKEN>"
      }
    }
  }
}
```

### Cursor

In `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "buoy-apify": {
      "url": "https://<your-actor-standby-url>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_APIFY_API_TOKEN>"
      }
    }
  }
}
```

### n8n

Use the MCP Client node with transport **HTTP Streamable**, URL `https://<your-actor-standby-url>/mcp`, and header `Authorization: Bearer <YOUR_APIFY_API_TOKEN>`.

## Pay-per-event pricing

| Event         | When it fires                                              | Suggested price |
| ------------- | ---------------------------------------------------------- | --------------- |
| `light-read`  | `list_drift_rules`, `suggest_token_for_value`              | $0.005          |
| `drift-audit` | Actor repo scan, `audit_github_repo`, `audit_code_snippet` | $0.05           |

The Actor calls `Actor.charge({ eventName, count })` and stops when `eventChargeLimitReached` is true. Input validation, token JSON parsing, filename checks, and the shallow clone all finish **before** a charge, so invalid or failed preflight runs are not billed. Local runs outside Apify skip charging so development does not error. Set the live prices in Apify Console when you publish; the values in `.actor/pay_per_event.json` are the defaults shipped with the Actor.

Standby billing uses a server-generated request ID. Client-supplied `x-actor-request-id` is ignored because it is not verified as Apify-injected. Apify Standby may still forward tracing headers; they are not used as Pay-Per-Event dedupe keys.

## Local development

From the **repository root**:

```bash
pnpm install
pnpm build
pnpm --filter @buoy-design/apify-actor test
```

Run the Actor against a public repo (after build):

```bash
cd apps/apify-actor
echo '{"repositoryUrl":"https://github.com/owner/repo"}' | APIFY_LOCAL_STORAGE_DIR=./storage node dist/main.js
```

Run Standby MCP locally:

```bash
BUOY_ACTOR_SERVER=1 ACTOR_WEB_SERVER_PORT=4321 node apps/apify-actor/dist/main.js
curl -s http://127.0.0.1:4321/health
```

Docker (context **must** be the monorepo root):

```bash
docker build -f apps/apify-actor/Dockerfile -t buoy-apify-actor .
```

## Publish to Apify Store (manual)

Do this from a machine that owns the Apify account. This repository does not log in, push, or enable billing.

1. `npm install -g apify-cli` then `apify login`
2. Complete Apify KYC / payout details if this is the first monetized Actor
3. From `apps/apify-actor`, run `apify push` (the Actor sets `dockerContextDir` to the monorepo root)
4. In Apify Console, open the Actor → Monetization → Pay per event, and set prices for `light-read` and `drift-audit`
5. Enable the server interface (Standby), confirm `/mcp`, and optionally switch tenancy to multi-tenant once PPE is on
6. Publish to Apify Store from the Actor's Publication tab

For ongoing PR enforcement, install Buoy from [buoy.design](https://buoy.design) rather than polling this Actor.

## Source

This Actor lives in the Buoy monorepo at `apps/apify-actor`. Issues: [github.com/ahoybuoy/buoy](https://github.com/ahoybuoy/buoy).
