/**
 * The root loader refreshes after the two saves that change what it
 * snapshots (formatting preferences and the theme), and only then.
 *
 * @see {@link file://../../app/root.tsx}
 */
import { describe, expect, it, vi } from "vitest";
import { shouldRevalidate } from "~/root";

// @vitest-environment node

// why: importing root loads ~/database/db.server, whose module-level connect
// rejects in a DB-less test run; shouldRevalidate never touches the db.
vi.mock("~/database/db.server", () => ({ db: {} }));

/** Calls the root gate as React Router does for a form submission. */
function afterSubmitting(intent: string | null, actionStatus = 200) {
  const formData = new FormData();
  if (intent) formData.set("intent", intent);
  return shouldRevalidate({
    formData,
    actionStatus,
    defaultShouldRevalidate: actionStatus < 400,
  } as Parameters<typeof shouldRevalidate>[0]);
}

describe("root shouldRevalidate", () => {
  it("refreshes after a theme save, so the saved choice sticks", () => {
    expect(afterSubmitting("updateAppearance")).toBe(true);
  });

  it("stays put after a theme save that failed, so the page is not replaced", () => {
    // 503: no answer (keepAppearanceOnSaveFailure); 400: a refused pick.
    expect(afterSubmitting("updateAppearance", 503)).toBe(false);
    expect(afterSubmitting("updateAppearance", 400)).toBe(false);
  });

  it("refreshes after a formatting preferences save", () => {
    expect(afterSubmitting("updateFormatPrefs")).toBe(true);
  });

  it("stays put after any other submission or a plain navigation", () => {
    expect(afterSubmitting("updateUser")).toBe(false);
    expect(afterSubmitting(null)).toBe(false);
    expect(
      shouldRevalidate({
        defaultShouldRevalidate: true,
      } as Parameters<typeof shouldRevalidate>[0])
    ).toBe(false);
  });
});
