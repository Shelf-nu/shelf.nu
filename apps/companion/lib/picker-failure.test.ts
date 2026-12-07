/**
 * Tests for opening a photo picker: the steps, the notices and the Sentry
 * event a failed step sends.
 *
 * @see {@link file://./picker-failure.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  describePickerDenied,
  describePickerFailure,
  openPicker,
  pickerFailureEvent,
  pickerNoticeFor,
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
    const {
      ran,
      reported,
      steps: s,
    } = steps({
      launch: () => Promise.reject(error),
    });

    const opening = await openPicker("camera", s);

    assert.deepEqual(opening, { kind: "failed", step: "launch" });
    assert.deepEqual(ran, ["request", "launch"]);
    assert.deepEqual(reported, [["camera", "launch", error]]);
  });
});

describe("pickerNoticeFor", () => {
  it("asks for access when the person refused it", () => {
    assert.deepEqual(
      pickerNoticeFor({ kind: "denied" }, "camera"),
      describePickerDenied("camera")
    );
    assert.equal(
      pickerNoticeFor({ kind: "denied" }, "library")?.title,
      "Permission needed"
    );
  });

  it("says the picker could not open when a step failed", () => {
    assert.deepEqual(
      pickerNoticeFor({ kind: "failed", step: "permission" }, "library"),
      describePickerFailure("library")
    );
    assert.deepEqual(
      pickerNoticeFor({ kind: "failed", step: "launch" }, "camera"),
      describePickerFailure("camera")
    );
  });

  it("says nothing when the picker ran, a cancel included", () => {
    assert.equal(
      pickerNoticeFor({ kind: "opened", result: { canceled: true } }, "camera"),
      null
    );
  });
});

describe("pickerFailureEvent", () => {
  it("keeps a failed access request and a failed launch in separate issues", () => {
    const permission = pickerFailureEvent(
      "camera",
      "permission",
      new Error("x")
    );
    const launch = pickerFailureEvent("camera", "launch", new Error("x"));

    assert.deepEqual(permission.fingerprint, [
      "image-picker",
      "camera",
      "permission",
    ]);
    assert.notDeepEqual(permission.fingerprint, launch.fingerprint);
    assert.equal(permission.tags.picker_step, "permission");
    assert.equal(launch.tags.picker_source, "camera");
  });

  it("sends the error message, whatever was thrown", () => {
    assert.equal(
      pickerFailureEvent(
        "library",
        "launch",
        new Error("User rejected permissions")
      ).extra.message,
      "User rejected permissions"
    );
    assert.equal(
      pickerFailureEvent("library", "launch", "plain text").extra.message,
      "plain text"
    );
  });
});
