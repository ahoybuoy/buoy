import { Actor } from "apify";
import { auditProjectDirectory, preflightProjectAudit } from "./audit.js";
import { chargeOrThrow } from "./charge.js";
import { cleanupClone, clonePublicGitHubRepo } from "./github.js";
import {
  isStandbyMode,
  resolveListenPort,
  startHttpServer,
} from "./http-server.js";
import { assertSafeMonitorKey, parseActorInput } from "./input.js";
import { apifyMonitorStore, diffAgainstMonitor } from "./monitor.js";
import { CHARGE_EVENTS } from "./types.js";

async function runActorMode(): Promise<void> {
  const raw = (await Actor.getInput()) ?? {};
  const input = parseActorInput(raw);
  assertSafeMonitorKey(input.monitorKey);

  let workDir: string | undefined;
  try {
    const cloned = await clonePublicGitHubRepo(input);
    workDir = cloned.workDir;
    await preflightProjectAudit(cloned.projectRoot, input);
    await chargeOrThrow(CHARGE_EVENTS.driftAudit);
    const result = await auditProjectDirectory(cloned.projectRoot, {
      ...input,
      ref: cloned.ref ?? input.ref,
    });

    if (input.diffMode && input.monitorKey) {
      const store = await apifyMonitorStore();
      result.monitor = await diffAgainstMonitor(
        store,
        input.monitorKey,
        result.drifts,
      );
    }

    await Actor.pushData({
      type: "summary",
      repositoryUrl: result.repositoryUrl,
      ref: result.ref,
      subpath: result.subpath,
      scannedAt: result.scannedAt,
      ...result.summary,
      newDriftCount: result.monitor?.newCount ?? null,
      warnings: result.warnings,
    });

    const driftItems = (result.monitor?.newDrift ?? result.drifts).map(
      (drift) => ({
        ...drift,
        type: "drift" as const,
        driftType: drift.type,
        isNew: Boolean(result.monitor),
      }),
    );
    if (driftItems.length > 0) await Actor.pushData(driftItems);

    if (input.includeFixes !== false) {
      for (const fix of result.fixes) {
        await Actor.pushData({ type: "fix", ...fix });
      }
    }

    await Actor.setValue("OUTPUT", result);
  } finally {
    await cleanupClone(workDir);
  }
}

async function runStandbyMode(): Promise<void> {
  const port = resolveListenPort();
  const started = await startHttpServer({ port, host: "0.0.0.0" });
  console.log(
    `Buoy MCP server listening on ${started.port} (POST /mcp, GET /health)`,
  );
}

async function main(): Promise<void> {
  await Actor.init();
  const standby =
    isStandbyMode() || Actor.config.get("metaOrigin") === "STANDBY";

  if (standby) {
    await runStandbyMode();
    return;
  }

  try {
    await runActorMode();
    await Actor.exit();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    await Actor.fail(message);
  }
}

await main();
