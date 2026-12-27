import { describe, expect, it } from "vitest";
import {
  parseActorInput,
  resolveSafeSubpath,
  InputValidationError,
} from "../input.js";
import { parseGitHubRepositoryUrl, UnsafeRepositoryError } from "../github.js";

describe("input validation", () => {
  it("parses a complete actor input and applies defaults", () => {
    const input = parseActorInput({
      repositoryUrl: "https://github.com/ahoybuoy/buoy",
      includeFixes: true,
    });
    expect(input.repositoryUrl).toBe("https://github.com/ahoybuoy/buoy");
    expect(input.maxFiles).toBe(4000);
    expect(input.includeFixes).toBe(true);
    expect(input.diffMode).toBe(false);
  });

  it("enables diff mode when a monitorKey is present", () => {
    const input = parseActorInput({
      repositoryUrl: "https://github.com/ahoybuoy/buoy",
      monitorKey: "daily-main",
    });
    expect(input.diffMode).toBe(true);
  });

  it("rejects missing repositoryUrl", () => {
    expect(() => parseActorInput({})).toThrow(InputValidationError);
  });

  it("rejects config that is not an object", () => {
    expect(() =>
      parseActorInput({
        repositoryUrl: "https://github.com/ahoybuoy/buoy",
        config: "[]",
      }),
    ).toThrow(/config must be a JSON object/);
  });
});

describe("safe GitHub URL handling", () => {
  it("accepts a public https GitHub repo URL", () => {
    const parsed = parseGitHubRepositoryUrl("https://github.com/ahoybuoy/buoy");
    expect(parsed.owner).toBe("ahoybuoy");
    expect(parsed.repo).toBe("buoy");
    expect(parsed.cloneUrl).toBe("https://github.com/ahoybuoy/buoy.git");
  });

  it("reads a ref from a /tree/ URL", () => {
    const parsed = parseGitHubRepositoryUrl(
      "https://github.com/ahoybuoy/buoy/tree/main",
    );
    expect(parsed.refFromUrl).toBe("main");
  });

  it.each([
    "http://github.com/ahoybuoy/buoy",
    "git@github.com:ahoybuoy/buoy.git",
    "file:///etc/passwd",
    "https://gitlab.com/ahoybuoy/buoy",
    "https://127.0.0.1/ahoybuoy/buoy",
    "https://localhost/ahoybuoy/buoy",
    "https://github.com.evil.example/ahoybuoy/buoy",
    "https://user:pass@github.com/ahoybuoy/buoy",
    "https://github.com:8443/ahoybuoy/buoy",
    "/tmp/repo",
    "https://github.com/ahoybuoy",
  ])("rejects unsafe URL %s", (url) => {
    expect(() => parseGitHubRepositoryUrl(url)).toThrow(UnsafeRepositoryError);
  });

  it("rejects subpath traversal and absolute paths", () => {
    expect(() => resolveSafeSubpath("/tmp/repo", "../etc")).toThrow(
      InputValidationError,
    );
    expect(() => resolveSafeSubpath("/tmp/repo", "/etc/passwd")).toThrow(
      InputValidationError,
    );
    expect(() => resolveSafeSubpath("/tmp/repo", "foo/../../etc")).toThrow(
      InputValidationError,
    );
    expect(resolveSafeSubpath("/tmp/repo", "packages/ui")).toBe(
      "/tmp/repo/packages/ui",
    );
  });
});
