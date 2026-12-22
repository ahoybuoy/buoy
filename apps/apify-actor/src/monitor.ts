import { driftFingerprint } from "./serialize.js";
import type { MonitorDiff, SerializedDrift } from "./types.js";

export interface MonitorStore {
  get(key: string): Promise<SerializedDrift[] | null>;
  set(key: string, drifts: SerializedDrift[]): Promise<void>;
}

const memory = new Map<string, SerializedDrift[]>();

export const memoryMonitorStore: MonitorStore = {
  async get(key) {
    return memory.get(key) ?? null;
  },
  async set(key, drifts) {
    memory.set(key, drifts);
  },
};

export function resetMemoryMonitorStore(): void {
  memory.clear();
}

export async function apifyMonitorStore(): Promise<MonitorStore> {
  try {
    const { Actor } = await import("apify");
    return {
      async get(key) {
        const value = await Actor.getValue<SerializedDrift[]>(`MONITOR_${key}`);
        return value ?? null;
      },
      async set(key, drifts) {
        await Actor.setValue(`MONITOR_${key}`, drifts);
      },
    };
  } catch {
    return memoryMonitorStore;
  }
}

export async function diffAgainstMonitor(
  store: MonitorStore,
  monitorKey: string,
  drifts: SerializedDrift[],
): Promise<MonitorDiff> {
  const previous = (await store.get(monitorKey)) ?? [];
  const previousIds = new Set(previous.map(driftFingerprint));
  const currentIds = new Set(drifts.map(driftFingerprint));
  const newDrift = drifts.filter(
    (drift) => !previousIds.has(driftFingerprint(drift)),
  );
  const resolvedIds = previous
    .filter((drift) => !currentIds.has(driftFingerprint(drift)))
    .map((drift) => drift.id);
  await store.set(monitorKey, drifts);
  return {
    monitorKey,
    previousCount: previous.length,
    newCount: newDrift.length,
    resolvedCount: resolvedIds.length,
    newDrift,
    resolvedIds,
  };
}
