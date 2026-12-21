/**
 * Regression tests for GitHub issues #18, #19 and #21: Mantine style
 * props, hex inside a border shorthand, off-scale radius, and DTCG aliases.
 */
import { describe, expect, it } from "vitest";
import { vol } from "memfs";
import { ReactComponentScanner } from "./react-scanner.js";
import { TokenScanner } from "./token-scanner.js";

describe("issue #18: Mantine style props are scanned", () => {
  it("flags c, bg and p literals on a Mantine Text", async () => {
    vol.fromJSON({
      "/project/src/ProbeMantine.tsx": `
import { Text } from '@mantine/core';
export const ProbeMantine = () => (
  <div>
    <Text c="#2563eb">brand colour prop</Text>
    <Text bg="#1a1a18">ink background prop</Text>
    <Text p={16}>spacing prop</Text>
  </div>
);
`,
    });
    const scanner = new ReactComponentScanner({ projectRoot: "/project", include: ["src/**/*.tsx"] });
    const result = await scanner.scan();
    const values = (result.items[0]!.metadata.hardcodedValues || []).map((v) => [v.property, v.value]);
    expect(values).toEqual(expect.arrayContaining([
      ["c", "#2563eb"],
      ["bg", "#1a1a18"],
      ["p", "16px"],
    ]));
  });
});

describe("issue #21: shorthand colours, radius and Tailwind-adjacent literals", () => {
  it("flags a hex inside a border shorthand", async () => {
    vol.fromJSON({
      "/project/src/PresenceIndicator.tsx": `
export const PresenceIndicator = () => (
  <div style={{ border: '2px solid #fafaf8' }} />
);
`,
    });
    const scanner = new ReactComponentScanner({ projectRoot: "/project", include: ["src/**/*.tsx"] });
    const result = await scanner.scan();
    const values = (result.items[0]!.metadata.hardcodedValues || []).map((v) => v.value);
    expect(values).toContain("#fafaf8");
  });

  it("flags an off-scale border radius and font size", async () => {
    vol.fromJSON({
      "/project/src/ProbeNearMiss.tsx": `
export const ProbeNearMiss = () => (
  <div style={{ fontSize: '15px', borderRadius: '5px' }} />
);
`,
    });
    const scanner = new ReactComponentScanner({ projectRoot: "/project", include: ["src/**/*.tsx"] });
    const result = await scanner.scan();
    const values = (result.items[0]!.metadata.hardcodedValues || []).map((v) => [v.property, v.value]);
    expect(values).toEqual(expect.arrayContaining([
      ["fontSize", "15px"],
      ["borderRadius", "5px"],
    ]));
  });

  it("flags hex colours stored on a status map used as a background", async () => {
    vol.fromJSON({
      "/project/src/PresenceIndicator.tsx": `
const DOT = {
  online: '#16a34a',
  away:   '#ea580c',
  busy:   '#dc2626',
};
export const PresenceIndicator = () => (
  <span style={{ background: DOT.online }} />
);
`,
    });
    const scanner = new ReactComponentScanner({ projectRoot: "/project", include: ["src/**/*.tsx"] });
    const result = await scanner.scan();
    const values = result.items.flatMap((c) => (c.metadata.hardcodedValues || []).map((v) => v.value));
    expect(values).toEqual(expect.arrayContaining(["#16a34a", "#ea580c", "#dc2626"]));
  });
});

describe("issue #19: DTCG aliases resolve to primitive values", () => {
  it("gives feedback.success the hex of color.green.6", async () => {
    vol.fromJSON({
      "/project/tokens/primitives.json": JSON.stringify({
        color: { green: { "6": { $value: "#16a34a", $type: "color" } } },
      }),
      "/project/tokens/semantic-light.json": JSON.stringify({
        feedback: { success: { $value: "{color.green.6}", $type: "color" } },
      }),
    });
    const scanner = new TokenScanner({ projectRoot: "/project", files: ["tokens/**/*.json"] });
    const result = await scanner.scan();
    const success = result.items.find((t) => t.name === "feedback.success");
    expect(success?.value).toEqual({ type: "color", hex: "#16a34a" });
    expect(success?.aliases).toContain("color.green.6");
  });
});
