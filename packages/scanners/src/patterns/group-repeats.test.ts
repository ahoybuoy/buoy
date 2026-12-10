import { describe, expect, it } from "vitest";
import { groupRepeats } from "./hardcoded-values.js";

describe("groupRepeats", () => {
  it("keeps each place's own elements beside the union", () => {
    // CodeRabbit on #49: a filter that drops some places needs to know
    // which element each place was on.
    const [colour] = groupRepeats([
      { type: "color", property: "color", value: "#777777", location: "line 3", elements: ["el@A"] },
      { type: "color", property: "color", value: "#777777", location: "line 7", elements: ["el@B"] },
      { type: "color", property: "color", value: "#777777", location: "line 9" },
    ]);
    expect(colour).toMatchObject({
      location: "line 3",
      alsoAt: ["line 7", "line 9"],
      elements: ["el@A", "el@B"],
      elementsAt: [["el@A"], ["el@B"], []],
    });
  });

  it("adds no per-place elements when no place has any", () => {
    const [spacing] = groupRepeats([
      { type: "spacing", property: "padding", value: "13px", location: "line 3" },
      { type: "spacing", property: "padding", value: "13px", location: "line 4" },
    ]);
    expect(spacing!.elementsAt).toBeUndefined();
    expect(spacing!.alsoAt).toEqual(["line 4"]);
  });
});
