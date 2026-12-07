import { describe, it, expect } from "vitest";
import { windowBackground } from "../../src/main/appearance";
import { normaliseSettings } from "../../src/main/settings";

describe("appearance", () => {
  it("window background follows the theme", () => {
    expect(windowBackground(true)).toBe("#1D1D1D");
    expect(windowBackground(false)).toBe("#FFFFFF");
  });
  it("older settings without appearance read as system", () => {
    expect(normaliseSettings({ onboarded: true } as any).appearance).toBe("system");
  });
  it("an unknown appearance value reads as system", () => {
    expect(normaliseSettings({ appearance: "purple" } as any).appearance).toBe("system");
  });
  it("a known appearance value is kept", () => {
    expect(normaliseSettings({ appearance: "dark" } as any).appearance).toBe("dark");
  });
});
