/**
 * Tests for which of a member's workspaces they may have selected.
 *
 * @see {@link file://./selectable-workspace.ts}
 */
import { describe, expect, it } from "vitest";
import { isSelectableWorkspace } from "./selectable-workspace";

describe("isSelectableWorkspace", () => {
  it("keeps an SSO user out of their personal workspace", () => {
    expect(
      isSelectableWorkspace({ isSsoUser: true, organizationType: "PERSONAL" })
    ).toBe(false);
  });

  it.each([
    { isSsoUser: true, organizationType: "TEAM" as const },
    { isSsoUser: false, organizationType: "TEAM" as const },
    { isSsoUser: false, organizationType: "PERSONAL" as const },
  ])(
    "lets isSsoUser=$isSsoUser select a $organizationType workspace",
    (args) => {
      expect(isSelectableWorkspace(args)).toBe(true);
    }
  );
});
