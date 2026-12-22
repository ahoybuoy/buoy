import { describe, expect, it, vi } from "vitest";
import {
  diffAgainstMonitor,
  memoryMonitorStore,
  resetMemoryMonitorStore,
} from "../monitor.js";
import type { SerializedDrift } from "../types.js";

const { openKeyValueStore } = vi.hoisted(() => ({
  openKeyValueStore: vi.fn(),
}));

vi.mock("apify", () => ({
  Actor: { openKeyValueStore },
}));

const drift = (id: string, file: string): SerializedDrift => ({
  id,
  type: "hardcoded-value",
  severity: "warning",
  message: `Hardcoded color in ${file}`,
  file,
  current: "#fff",
});

describe("monitor diff", () => {
  it("flags newly introduced drift on a later run", async () => {
    resetMemoryMonitorStore();
    const first = await diffAgainstMonitor(memoryMonitorStore, "daily", [
      drift("a", "src/A.tsx"),
    ]);
    expect(first.newCount).toBe(1);

    const second = await diffAgainstMonitor(memoryMonitorStore, "daily", [
      drift("a", "src/A.tsx"),
      drift("b", "src/B.tsx"),
    ]);
    expect(second.previousCount).toBe(1);
    expect(second.newCount).toBe(1);
    expect(second.newDrift[0]?.file).toBe("src/B.tsx");
  });

  it("opens a named KV store so diffs persist across Actor runs", async () => {
    const values = new Map<string, unknown>();
    openKeyValueStore.mockImplementation(async (name: string) => {
      expect(name).toBe("buoy-design-drift-monitor");
      return {
        getValue: async (key: string) => values.get(key) ?? null,
        setValue: async (key: string, value: unknown) => {
          values.set(key, value);
        },
      };
    });

    const { apifyMonitorStore, MONITOR_STORE_NAME } = await import(
      "../monitor.js"
    );
    const store = await apifyMonitorStore();
    await store.set("daily", [drift("a", "src/A.tsx")]);
    expect(openKeyValueStore).toHaveBeenCalledWith(MONITOR_STORE_NAME);
    expect(await store.get("daily")).toEqual([drift("a", "src/A.tsx")]);
  });
});
