/**
 * How a picker save reports a removal refused after its other changes were
 * written.
 *
 * @see {@link file://./picker-removal-guard.server.ts}
 */
import { describe, expect, it, vi } from "vitest";
import { ShelfError } from "~/utils/error";
import { refusalAfterSavedChanges } from "./picker-removal-guard.server";

// why: the module's readers import the database client; these cases only
// exercise the pure error rewrite.
vi.mock("~/database/db.server", () => ({ db: {} }));

const refusal = new ShelfError({
  cause: null,
  status: 400,
  label: "Booking",
  message: '"ZZ Camera" is checked out on this booking.',
  shouldBeCaptured: false,
});

describe("refusalAfterSavedChanges", () => {
  it("adds that the other changes were saved to a refusal that followed them", () => {
    const result = refusalAfterSavedChanges(refusal, true);

    expect(result).toBeInstanceOf(ShelfError);
    expect((result as ShelfError).status).toBe(400);
    expect((result as ShelfError).message).toBe(
      '"ZZ Camera" is checked out on this booking. The other changes in this save were saved.'
    );
  });

  it("leaves a refusal alone when nothing was saved before it", () => {
    expect(refusalAfterSavedChanges(refusal, false)).toBe(refusal);
  });

  it("leaves an error that is not a refusal alone", () => {
    const failure = new ShelfError({
      cause: null,
      status: 500,
      label: "Booking",
      message: "Something went wrong.",
    });

    expect(refusalAfterSavedChanges(failure, true)).toBe(failure);
  });
});
