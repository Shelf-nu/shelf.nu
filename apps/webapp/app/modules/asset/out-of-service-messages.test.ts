/**
 * The toasts for taking assets out of service and putting them back.
 *
 * @see {@link file://./out-of-service-messages.ts}
 */
import {
  bulkOutOfServiceResultMessage,
  takeOutOfServiceMessage,
} from "./out-of-service-messages";

const NONE_SKIPPED = {
  quantityTracked: 0,
  archived: 0,
  unchanged: 0,
  deleted: 0,
};

describe("takeOutOfServiceMessage", () => {
  it("says what the state means", () => {
    expect(takeOutOfServiceMessage({ modelReservationsShort: 0 })).toEqual({
      title: "Asset out of service",
      message: "Nothing new can start on it until it is put back in service.",
    });
  });

  it("says how many model reservations are now short, without asking", () => {
    expect(takeOutOfServiceMessage({ modelReservationsShort: 1 }).message).toBe(
      "Nothing new can start on it until it is put back in service. 1 model reservation is now short of units."
    );
    expect(takeOutOfServiceMessage({ modelReservationsShort: 3 }).message).toBe(
      "Nothing new can start on it until it is put back in service. 3 model reservations are now short of units."
    );
  });

  it("says nothing about reservations when they could not be counted", () => {
    expect(
      takeOutOfServiceMessage({ modelReservationsShort: null }).message
    ).toBe("Nothing new can start on it until it is put back in service.");
  });
});

describe("bulkOutOfServiceResultMessage", () => {
  it("counts the assets taken out when none were skipped", () => {
    expect(
      bulkOutOfServiceResultMessage({
        direction: "take-out",
        changed: 4,
        skipped: NONE_SKIPPED,
      })
    ).toEqual({
      title: "Assets out of service",
      message: "4 assets taken out of service.",
      success: true,
    });
  });

  it("names each reason rows were skipped for, and the model shortfall", () => {
    expect(
      bulkOutOfServiceResultMessage({
        direction: "take-out",
        changed: 1,
        skipped: { quantityTracked: 2, archived: 1, unchanged: 3, deleted: 0 },
        modelReservationsShort: 2,
      }).message
    ).toBe(
      "1 asset taken out of service. 6 skipped (2 quantity-tracked, 1 archived and 3 already out of service). 2 model reservations are now short of units."
    );
  });

  it("words a put-back run the same way", () => {
    expect(
      bulkOutOfServiceResultMessage({
        direction: "put-back",
        changed: 2,
        skipped: { quantityTracked: 0, archived: 0, unchanged: 1, deleted: 0 },
        // Never reported for a put-back.
        modelReservationsShort: 5,
      })
    ).toEqual({
      title: "Assets back in service",
      message:
        "2 assets put back in service. 1 skipped (1 already in service).",
      success: true,
    });
  });

  it("counts the assets deleted while the change ran among the skipped", () => {
    expect(
      bulkOutOfServiceResultMessage({
        direction: "take-out",
        changed: 2,
        skipped: { quantityTracked: 0, archived: 0, unchanged: 1, deleted: 1 },
      }).message
    ).toBe(
      "2 assets taken out of service. 2 skipped (1 already out of service and 1 deleted)."
    );
  });

  it("is not a success when nothing changed, and says why", () => {
    expect(
      bulkOutOfServiceResultMessage({
        direction: "put-back",
        changed: 0,
        skipped: { quantityTracked: 1, archived: 2, unchanged: 0, deleted: 0 },
      })
    ).toEqual({
      title: "Nothing changed",
      message:
        "None of the selected assets could be put back in service. 3 skipped (1 quantity-tracked and 2 archived).",
      success: false,
    });
  });
});
