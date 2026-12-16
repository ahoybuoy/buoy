import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { BuoyConfig } from "../../config/schema.js";

vi.mock("../../cloud/config.js", () => ({
  getApiToken: vi.fn(() => "tok"),
  getApiEndpoint: vi.fn(() => "https://api.example.test"),
}));

const { configDecisions, fetchCloudDecisions, mergeDecisions, parseGitHubRepo } = await import("../team-decisions.js");
const cloudConfig = await import("../../cloud/config.js");

const config = (drift: Partial<BuoyConfig["drift"]>) => ({ drift: { ignore: [], promote: [], enforce: [], ...drift } }) as unknown as BuoyConfig;

describe("configDecisions", () => {
  it("returns .buoy.yaml rules that apply to the file", () => {
    const out = configDecisions(config({
      ignore: [
        { value: "text-[12.5px]", reason: "our caption size" },
        { value: "#ff3e81", file: "src/marketing/**", reason: "campaign colour" },
      ],
      enforce: [{ type: "hardcoded-color", file: "src/components/**", reason: "components use tokens only" }],
    }), "src/components/Card.tsx");
    expect(out.leaveAlone).toEqual([{ text: "text-[12.5px]: our caption size" }]);
    expect(out.alwaysFlag).toEqual([{ text: "type hardcoded-color in src/components/**: components use tokens only" }]);
  });

  it("includes a stored date and ignores a value that is not a date", () => {
    const out = configDecisions(config({
      ignore: [
        { value: "text-[12.5px]", reason: "our caption size", date: "2026-03-02" },
        { value: "4px", reason: "optical", date: "not a date" },
        { value: "8px", reason: "grid", date: "  " },
        { value: "1px", reason: "no such day", date: "2026-02-30" },
        { value: "3px", reason: "not a leap day", date: "2026-02-29" },
        { value: "5px", reason: "leap day", date: "2024-02-29" },
        { value: "6px", reason: "written out", date: "February 30, 2026" },
      ],
      enforce: [{ type: "hardcoded-color", reason: "tokens only", date: "2024-11-03T18:30:00Z" }],
      promote: [{ value: "#ff3e81", to: "critical", reason: "campaign colour", date: "2025-01-09" }],
    }), "src/components/Card.tsx");
    expect(out.leaveAlone.map((d) => d.text)).toEqual([
      "text-[12.5px] (decided 2026-03-02): our caption size",
      "4px: optical",
      "8px: grid",
      "1px: no such day",
      "3px: not a leap day",
      "5px (decided 2024-02-29): leap day",
      "6px: written out",
    ]);
    expect(out.leaveAlone[0]?.at).toBe(Date.parse("2026-03-02"));
    expect(out.leaveAlone[1]?.at).toBeUndefined();
    expect(out.alwaysFlag.map((d) => d.text)).toEqual([
      "type hardcoded-color (decided 2024-11-03): tokens only",
      "#ff3e81 (decided 2025-01-09): campaign colour",
    ]);
  });
});

describe("parseGitHubRepo", () => {
  it("reads ssh and https remotes", () => {
    expect(parseGitHubRepo("git@github.com:sastrum/sastrum-app.git")).toBe("sastrum/sastrum-app");
    expect(parseGitHubRepo("https://github.com/ahoybuoy/buoy\n")).toBe("ahoybuoy/buoy");
    expect(parseGitHubRepo("https://gitlab.com/a/b.git")).toBeNull();
  });
});

describe("fetchCloudDecisions", () => {
  afterEach(() => vi.mocked(cloudConfig.getApiToken).mockReturnValue("tok"));

  function repoWithRemote() {
    const dir = mkdtempSync(join(tmpdir(), "buoy-dec-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:sastrum/sastrum-app.git"], { cwd: dir });
    return dir;
  }

  it("asks Buoy Cloud for this repo and file", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      file: [{ value: "text-[12.5px]", reason: "by design", source: "reply" }],
      recurring: [{ value: "text-[12.5px]", files: 6, reason: "by design" }],
    }), { status: 200 }));
    const out = await fetchCloudDecisions(repoWithRemote(), "src/a.tsx", fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.example.test/api/v1/decisions?repo=sastrum%2Fsastrum-app&file=src%2Fa.tsx",
      expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
    );
    expect(mergeDecisions({ leaveAlone: [], alwaysFlag: [] }, out).leaveAlone).toEqual([
      "text-[12.5px] in this file: by design",
      "text-[12.5px] (kept in 6 files): by design",
    ]);
  });

  it("degrades quietly: logged out, not on Buoy, or offline", async () => {
    vi.mocked(cloudConfig.getApiToken).mockReturnValue(undefined);
    expect(await fetchCloudDecisions(repoWithRemote(), "a.tsx")).toEqual({ unavailable: expect.stringMatching(/not logged in/) });
    vi.mocked(cloudConfig.getApiToken).mockReturnValue("tok");
    const notFound = vi.fn(async () => new Response("{}", { status: 404 }));
    expect(await fetchCloudDecisions(repoWithRemote(), "a.tsx", notFound as unknown as typeof fetch))
      .toEqual({ unavailable: "sastrum/sastrum-app is not on Buoy Cloud in this account" });
    const offline = vi.fn(async () => { throw new Error("ECONNREFUSED"); });
    const merged = mergeDecisions({ leaveAlone: ["x"], alwaysFlag: [] }, await fetchCloudDecisions(repoWithRemote(), "a.tsx", offline as unknown as typeof fetch));
    expect(merged.leaveAlone).toEqual(["x"]);
    expect(merged.sources[1]).toMatch(/did not answer/);
  });

  it("renders a cloud date only when the payload includes one", () => {
    const merged = mergeDecisions({ leaveAlone: ["local"], alwaysFlag: [] }, {
      file: [
        { value: "text-[12.5px]", reason: "by design", source: "reply", date: "2026-10-01T15:04:00Z" },
        { value: "2px", reason: "hairline", source: "reply", date: "nope" },
      ],
      recurring: [{ value: "text-[12.5px]", files: 6, reason: "by design", date: "2024-01-15" }],
    });
    expect(merged.leaveAlone).toEqual([
      "local",
      "text-[12.5px] in this file (decided 2026-10-01): by design",
      "2px in this file: hairline",
      "text-[12.5px] (kept in 6 files, decided 2024-01-15): by design",
    ]);
  });

  it("keeps the first 20 when no decision has a date", () => {
    const lines = Array.from({ length: 25 }, (_, i) => `d-${i}`);
    const merged = mergeDecisions({ leaveAlone: lines, alwaysFlag: lines }, { unavailable: "offline" });
    expect(merged.leaveAlone).toEqual(lines.slice(0, 20));
    expect(merged.alwaysFlag).toEqual(lines.slice(0, 20));
  });

  it("prefers the newest dated decisions once the list is capped", () => {
    const local = Array.from({ length: 19 }, (_, i) => `local-${i}`);
    const merged = mergeDecisions({ leaveAlone: local, alwaysFlag: [] }, {
      file: [
        { value: "morning", reason: "a", source: "reply", date: "2026-06-01T01:00:00Z" },
        { value: "evening", reason: "b", source: "reply", date: "2026-06-01T22:00:00Z" },
      ],
      recurring: [{ value: "old", files: 3, reason: "then", date: "2020-01-01" }],
    });
    expect(merged.leaveAlone).toHaveLength(20);
    expect(merged.leaveAlone.slice(0, 3)).toEqual([
      "evening in this file (decided 2026-06-01): b",
      "morning in this file (decided 2026-06-01): a",
      "old (kept in 3 files, decided 2020-01-01): then",
    ]);
    expect(merged.leaveAlone).toContain("local-0");
    expect(merged.leaveAlone).not.toContain("local-18");
  });

  it("ranks a repeated line by its newest stored time without moving it", () => {
    const caption = { value: "12.5px", reason: "caption", source: "reply" as const };
    const others = Array.from({ length: 20 }, (_, i) => ({
      value: `v${i}`, reason: "r", source: "reply" as const, date: "2026-06-01T01:00:00Z",
    }));
    const capped = mergeDecisions({ leaveAlone: [], alwaysFlag: [] }, {
      file: [
        { ...caption, date: "2026-06-01T00:00:00Z" },
        { ...caption, date: "2026-06-01T02:00:00Z" },
        ...others,
      ],
      recurring: [],
    });
    expect(capped.leaveAlone).toHaveLength(20);
    expect(capped.leaveAlone[0]).toBe("12.5px in this file (decided 2026-06-01): caption");

    const open = mergeDecisions({ leaveAlone: [], alwaysFlag: [] }, {
      file: [
        { value: "a", reason: "r", source: "reply", date: "2026-06-01T00:00:00Z" },
        { value: "b", reason: "r", source: "reply", date: "2026-06-02" },
        { value: "a", reason: "r", source: "reply", date: "2026-06-01T02:00:00Z" },
      ],
      recurring: [],
    });
    expect(open.leaveAlone).toEqual([
      "a in this file (decided 2026-06-01): r",
      "b in this file (decided 2026-06-02): r",
    ]);
  });

  it("prefers newer always-flag rules when more than 20 apply", () => {
    const enforce = Array.from({ length: 21 }, (_, i) => ({
      type: "hardcoded-color",
      reason: `r${i}`,
      date: `2020-01-${String(i + 1).padStart(2, "0")}`,
    }));
    const merged = mergeDecisions(configDecisions(config({ enforce }), "src/a.tsx"), { unavailable: "offline" });
    expect(merged.alwaysFlag).toHaveLength(20);
    expect(merged.alwaysFlag[0]).toContain("(decided 2020-01-21)");
    expect(merged.alwaysFlag.some((line) => line.includes("2020-01-01"))).toBe(false);
    expect(merged.alwaysFlag.some((line) => line.includes("2020-01-02"))).toBe(true);
  });
});
