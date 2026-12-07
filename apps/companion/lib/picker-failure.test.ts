/**
 * Tests for `describePickerFailure` and `launchPickerOrNull`.
 *
 * @see {@link file://./picker-failure.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  describePickerFailure,
  launchPickerOrNull,
  type PickerSource,
} from "./picker-failure";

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

describe("launchPickerOrNull", () => {
  it("returns null and reports the error when the picker fails to open", async () => {
    const reported: [PickerSource, unknown][] = [];
    const error = new Error("User rejected permissions");

    const result = await launchPickerOrNull(
      "camera",
      Promise.reject(error),
      (source, err) => reported.push([source, err])
    );

    assert.equal(result, null);
    assert.deepEqual(reported, [["camera", error]]);
  });

  it("passes the picker result through and reports nothing when it opens", async () => {
    const reported: unknown[] = [];
    const picked = { canceled: true, assets: null };

    const result = await launchPickerOrNull(
      "library",
      Promise.resolve(picked),
      (...args) => reported.push(args)
    );

    assert.equal(result, picked);
    assert.deepEqual(reported, []);
  });
});
