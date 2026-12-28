/**
 * `readStorage` and `writeStorage` turn every storage failure into "not set",
 * so a blocked or full `localStorage` never breaks the screen using it.
 *
 * @see {@link file://./browser-storage.ts}
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readStorage, writeStorage } from "./browser-storage";

// @vitest-environment happy-dom

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("readStorage", () => {
  it("reads a stored value, and null for a key that is not set", () => {
    window.localStorage.setItem("pref", "scanner");

    expect(readStorage("pref")).toBe("scanner");
    expect(readStorage("missing")).toBeNull();
  });

  it("reads null when storage throws", () => {
    // why: a private window or blocked site data makes storage throw
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });

    expect(readStorage("pref")).toBeNull();
  });
});

describe("writeStorage", () => {
  it("stores a value, and removes the key for null", () => {
    writeStorage("pref", "camera");
    expect(window.localStorage.getItem("pref")).toBe("camera");

    writeStorage("pref", null);
    expect(window.localStorage.getItem("pref")).toBeNull();
  });

  it("ignores a write that storage refuses", () => {
    // why: a full quota or blocked site data makes storage throw
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });

    expect(() => writeStorage("pref", "scanner")).not.toThrow();
  });
});
