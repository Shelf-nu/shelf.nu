import {
  archivedAssetMessage,
  bulkArchiveResultMessage,
  draftBookingsNote,
  reinstateMessage,
} from "./archive-messages";

const draft = (name: string) => ({ id: name, name });

describe("draftBookingsNote", () => {
  it("says nothing when no draft holds the asset", () => {
    expect(draftBookingsNote([])).toBe("");
  });

  it("names the one draft", () => {
    expect(draftBookingsNote([draft("Shoot")])).toBe(
      ' It is still in the draft booking "Shoot", which can\'t be reserved until it is removed.'
    );
  });

  it("counts and names a few drafts for a bulk archive", () => {
    expect(draftBookingsNote([draft("A"), draft("B"), draft("C")], 4)).toBe(
      ' Some are still in 3 draft bookings ("A", "B" and 1 more), which can\'t be reserved until they are removed.'
    );
  });
});

describe("archivedAssetMessage", () => {
  it("says what archiving does", () => {
    expect(archivedAssetMessage([])).toBe(
      "The asset is hidden from your lists and can't be booked. You can reinstate it any time."
    );
  });

  it("adds the draft still holding the asset", () => {
    expect(archivedAssetMessage([draft("Shoot")])).toBe(
      "The asset is hidden from your lists and can't be booked. You can reinstate it any time. It is still in the draft booking \"Shoot\", which can't be reserved until it is removed."
    );
  });
});

describe("bulkArchiveResultMessage", () => {
  it("is not a success when nothing was archived", () => {
    expect(
      bulkArchiveResultMessage({ action: "archive", changed: 0, skipped: 1 })
    ).toEqual({
      title: "Nothing archived",
      message:
        "None of the 1 selected asset could be archived (checked out, in custody, in a reserved or checked-out booking, quantity-tracked, or already archived).",
      success: false,
    });
  });

  it("reports counts and the drafts still holding archived assets", () => {
    const result = bulkArchiveResultMessage({
      action: "archive",
      changed: 2,
      skipped: 0,
      draftBookings: [draft("Shoot")],
    });
    expect(result.success).toBe(true);
    expect(result.title).toBe("Assets archived");
    expect(result.message).toBe(
      '2 assets archived. Some are still in the draft booking "Shoot", which can\'t be reserved until they are removed.'
    );
  });

  it("words a reinstate run the same way", () => {
    expect(
      bulkArchiveResultMessage({ action: "reinstate", changed: 0, skipped: 2 })
        .title
    ).toBe("Nothing reinstated");
    expect(
      bulkArchiveResultMessage({ action: "reinstate", changed: 1, skipped: 1 })
        .message
    ).toBe(
      "1 reinstated, 1 skipped (not archived, or in a kit that is in custody or checked out)."
    );
  });
});

describe("reinstate messages and the out-of-service state", () => {
  it("says a reinstated asset is still out of service, first", () => {
    expect(
      reinstateMessage({ availableToBook: true, outOfService: true })
    ).toBe(
      "The asset is active again. It is still out of service: put it back in service to book it or give custody."
    );
  });

  it("does not offer putting it back as the way to book an asset whose switch says no", () => {
    expect(
      reinstateMessage({ availableToBook: false, outOfService: true })
    ).toBe(
      "The asset is active again. It is still out of service and marked as unavailable for bookings."
    );
  });

  it("says whether an in-service asset is bookable", () => {
    expect(
      reinstateMessage({ availableToBook: true, outOfService: false })
    ).toBe("The asset is active again and available to book.");
    expect(
      reinstateMessage({ availableToBook: false, outOfService: false })
    ).toBe(
      "The asset is active again. It is still marked as unavailable for bookings."
    );
  });

  it("counts the reinstated assets still out of service in a bulk run", () => {
    expect(
      bulkArchiveResultMessage({
        action: "reinstate",
        changed: 3,
        skipped: 0,
        stillOutOfService: 2,
      }).message
    ).toBe("3 assets reinstated. 2 of them are still out of service.");
    expect(
      bulkArchiveResultMessage({
        action: "reinstate",
        changed: 2,
        skipped: 1,
        stillOutOfService: 1,
      }).message
    ).toBe(
      "2 reinstated, 1 skipped (not archived, or in a kit that is in custody or checked out). 1 of them is still out of service."
    );
    expect(
      bulkArchiveResultMessage({
        action: "reinstate",
        changed: 1,
        skipped: 0,
        stillOutOfService: 1,
      }).message
    ).toBe("1 asset reinstated. It is still out of service.");
  });
});
