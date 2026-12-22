import { describe, expect, it } from "vitest";
import {
  diffAgainstMonitor,
  memoryMonitorStore,
  resetMemoryMonitorStore,
} from "../monitor.js";
import type { SerializedDrift } from "../types.js";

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
});
