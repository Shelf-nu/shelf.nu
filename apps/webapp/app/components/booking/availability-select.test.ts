/**
 * The note under the booking pickers' "Hide unavailable" option.
 *
 * @see {@link file://./availability-select.tsx}
 */
import { describe, expect, it } from "vitest";
import { hideUnavailableNote } from "./availability-select";

describe("hideUnavailableNote", () => {
  it("says which out-of-service assets stay listed in the asset picker", () => {
    expect(hideUnavailableNote("assets")).toBe(
      "Out-of-service assets stay listed if they are otherwise free, so you can see why they can't be added."
    );
  });

  it("says which kits holding one stay listed in the kit picker", () => {
    expect(hideUnavailableNote("kits")).toBe(
      "Kits with an out-of-service asset stay listed if they are otherwise free, so you can see why they can't be added."
    );
  });
});
