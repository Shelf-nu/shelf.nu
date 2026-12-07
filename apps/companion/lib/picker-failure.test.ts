/**
 * Tests for `describePickerFailure`.
 *
 * @see {@link file://./picker-failure.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { describePickerFailure } from "./picker-failure";

describe("describePickerFailure", () => {
  it("names the camera, and where to allow it, when the camera fails to open", () => {
    const notice = describePickerFailure("camera");

    assert.equal(notice.title, "Could not open the camera");
    assert.match(notice.message, /Settings/);
  });

  it("names the photo library when the library fails to open", () => {
    const notice = describePickerFailure("library");

    assert.equal(notice.title, "Could not open your photos");
    assert.match(notice.message, /Settings/);
  });
});
