/**
 * Tests for `describePickerFailure` and `openPicker`.
 *
 * @see {@link file://./picker-failure.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  describePickerFailure,
  openPicker,
  type PickerSource,
  type PickerStep,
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

describe("openPicker", () => {
  /** Steps that log what ran; each test overrides the ones it needs. */
  function steps(overrides: {
    requestAccess?: () => Promise<{ granted: boolean }>;
    launch?: () => Promise<string>;
  }) {
    const ran: string[] = [];
    const reported: [PickerSource, PickerStep, unknown][] = [];
    return {
      ran,
      reported,
      steps: {
        requestAccess: async () => {
          ran.push("request");
          return (
            overrides.requestAccess ?? (async () => ({ granted: true }))
          )();
        },
        launch: async () => {
          ran.push("launch");
          return (overrides.launch ?? (async () => "picked"))();
        },
        report: (source: PickerSource, step: PickerStep, error: unknown) => {
          reported.push([source, step, error]);
        },
      },
    };
  }

  it("launches once access is granted and passes the result through", async () => {
    const { ran, reported, steps: s } = steps({});

    const opening = await openPicker("library", s);

    assert.deepEqual(opening, { kind: "opened", result: "picked" });
    assert.deepEqual(ran, ["request", "launch"]);
    assert.deepEqual(reported, []);
  });

  it("does not launch when access is refused", async () => {
    const {
      ran,
      reported,
      steps: s,
    } = steps({
      requestAccess: async () => ({ granted: false }),
    });

    const opening = await openPicker("camera", s);

    assert.deepEqual(opening, { kind: "denied" });
    assert.deepEqual(ran, ["request"]);
    assert.deepEqual(reported, []);
  });

  it("reports a failed access request and does not launch", async () => {
    const error = new Error("Activity not ready");
    const {
      ran,
      reported,
      steps: s,
    } = steps({
      requestAccess: () => Promise.reject(error),
    });

    const opening = await openPicker("camera", s);

    assert.deepEqual(opening, { kind: "failed", step: "permission" });
    assert.deepEqual(ran, ["request"]);
    assert.deepEqual(reported, [["camera", "permission", error]]);
  });

  it("reports a picker that fails to open", async () => {
    const error = new Error("User rejected permissions");
    const { reported, steps: s } = steps({
      launch: () => Promise.reject(error),
    });

    const opening = await openPicker("camera", s);

    assert.deepEqual(opening, { kind: "failed", step: "launch" });
    assert.deepEqual(reported, [["camera", "launch", error]]);
  });
});
