/**
 * Regression tests for the independent review of PR #57.
 */
import { describe, expect, it } from "vitest";
import { vol } from "memfs";
import { ReactComponentScanner } from "./react-scanner.js";
import { TokenScanner } from "./token-scanner.js";

async function scan(source: string) {
  vol.fromJSON({ "/project/src/Probe.tsx": source });
  const scanner = new ReactComponentScanner({ projectRoot: "/project", include: ["src/**/*.tsx"] });
  const result = await scanner.scan();
  return {
    values: result.items.flatMap((c) => c.metadata.hardcodedValues ?? []),
    signals: scanner.getCollectedSignals().filter((s) => s.type === "color-value"),
  };
}

describe("M3: zero lengths are resets", () => {
  it("does not record p={0}, radius={0}, or padding: 0", async () => {
    const { values } = await scan(`
import { Box } from '@mantine/core';
export const Probe = () => (
  <div>
    <Box p={0} m={0} radius={0} />
    <div style={{ padding: 0, borderRadius: 0 }} />
  </div>
);
`);
    expect(values.map((v) => v.value)).not.toContain("0px");
  });
});

describe("M4: Mantine bd", () => {
  it("flags the colour inside a bd shorthand and records a numeric width", async () => {
    const { values } = await scan(`
import { Box } from '@mantine/core';
export const Probe = () => (
  <div>
    <Box bd="1px solid #fafaf8" />
    <Box bd={2} />
  </div>
);
`);
    expect(values.map((v) => v.value)).toEqual(expect.arrayContaining(["#fafaf8", "2px"]));
  });
});

describe("M5: module colour maps", () => {
  it("does not emit a signal for an unused or ignored map", async () => {
    const unused = await scan(`
const DOT = { online: '#16a34a' };
export const Probe = () => <span>no map</span>;
`);
    expect(unused.signals).toEqual([]);
    const ignored = await scan(`
const DOT = { online: '#16a34a' };
// buoy-ignore
export const Probe = () => <span style={{ background: DOT.online }} />;
`);
    expect(ignored.values).toEqual([]);
    expect(ignored.signals).toEqual([]);
  });

  it("reads maps written with as const and satisfies", async () => {
    const asConst = await scan(`
const DOT = { online: '#16a34a' } as const;
export const Probe = () => <span style={{ background: DOT.online }} />;
`);
    const satisfies = await scan(`
const DOT = { online: '#16a34a' } satisfies Record<string, string>;
export const Probe = () => <span style={{ background: DOT.online }} />;
`);
    expect(asConst.values.map((v) => v.value)).toContain("#16a34a");
    expect(satisfies.values.map((v) => v.value)).toContain("#16a34a");
  });
});

describe("M6: token fallbacks and nested colour functions", () => {
  it("does not flag a var() fallback or a malformed rgba(var()) match", async () => {
    const { values } = await scan(`
export const Probe = () => (
  <div>
    <div style={{ border: "1px solid var(--border-subtle, #e5e7eb)" }} />
    <div style={{ boxShadow: "0 1px 2px rgba(var(--shadow-rgb), 0.1)" }} />
  </div>
);
`);
    expect(values.map((v) => v.value)).not.toContain("#e5e7eb");
    expect(values.map((v) => v.value).join(" ")).not.toMatch(/rgba\(var/);
    expect(values.map((v) => v.value)).not.toContain("rgba( , 0.1)");
  });
});

describe("module colour maps", () => {
  it("ignores text uses, shadowed locals, and does not leak repeats across components", async () => {
    const text = await scan(`
const DOT = { online: '#16a34a' };
export const Probe = () => <span>{DOT.online}</span>;
`);
    expect(text.values).toEqual([]);

    const shadowed = await scan(`
const DOT = { online: '#16a34a' };
export const Probe = () => {
  const DOT = { online: 'online' };
  return <span style={{ background: DOT.online }} />;
};
`);
    expect(shadowed.values).toEqual([]);

    vol.fromJSON({
      "/project/src/Probe.tsx": `
const DOT = { online: '#16a34a' };
const OTHER = { online: '#16a34a' };
export const A = () => <span style={{ background: DOT.online, color: OTHER.online }} />;
export const B = () => <span style={{ background: DOT.online }} />;
`,
    });
    const scanner = new ReactComponentScanner({ projectRoot: "/project", include: ["src/**/*.tsx"] });
    const result = await scanner.scan();
    const b = result.items.find((c) => c.name === "B")!;
    expect(b.metadata.hardcodedValues?.[0]?.alsoAt ?? []).toEqual([]);
  });

  it("does not flag an rgb fallback inside var()", async () => {
    const { values } = await scan(`
export const Probe = () => <div style={{ border: '1px solid var(--border, rgb(255, 255, 255))' }} />;
`);
    expect(values.map((v) => v.value)).not.toContain("rgb(255, 255, 255)");
  });
});

describe("unresolved aliases stay raw", () => {
  it("stores a missing colour alias as raw, matching parseTokenFile", async () => {
    vol.fromJSON({
      "/project/tokens/semantic.json": JSON.stringify({ action: { primary: { $value: "{missing}", $type: "color" } } }),
    });
    const result = await new TokenScanner({ projectRoot: "/project", files: ["tokens/semantic.json"] }).scan();
    expect(result.items.find((t) => t.name === "action.primary")?.value).toEqual({ type: "raw", value: "{missing}" });
  });
});

describe("L1: map names are value references", () => {
  it("does not treat a JSX attribute or property name as a use of the map", async () => {
    const attr = await scan(`
const STATUS = { online: '#16a34a' };
export const Probe = () => <Badge STATUS="ok" />;
`);
    const prop = await scan(`
const STATUS = { online: '#16a34a' };
export const Probe = (props: { STATUS: string }) => <span>{props.STATUS}</span>;
`);
    expect(attr.values).toEqual([]);
    expect(prop.values).toEqual([]);
  });
});

describe("M7: token folders ignore manifests", () => {
  it("does not parse package.json or tsconfig.json as token files", async () => {
    vol.fromJSON({
      "/project/packages/tokens/package.json": JSON.stringify({ name: "tokens" }),
      "/project/packages/tokens/tsconfig.json": '{\n  // comment\n  "compilerOptions": {}\n}\n',
      "/project/packages/tokens/src/primitives.json": JSON.stringify({ color: { green: { $value: "#16a34a", $type: "color" } } }),
    });
    const result = await new TokenScanner({
      projectRoot: "/project",
      files: ["packages/tokens/**/*.json"],
    }).scan();
    expect(result.errors.filter((e) => e.code === "JSON_PARSE_ERROR")).toEqual([]);
    expect(result.items.map((t) => t.name)).toContain("color.green");
  });
});
