/**
 * The toasts after releasing custody of assets and of kits.
 *
 * @see {@link file://./release-messages.ts}
 */
import {
  assetReleasedMessage,
  assetsReleasedMessage,
  kitReleasedMessage,
  kitsReleasedMessage,
} from "./release-messages";

describe("assetReleasedMessage", () => {
  it("keeps saying an in-service asset is available again", () => {
    expect(assetReleasedMessage(false)).toBe("This asset is available again.");
  });

  it("says an out-of-service asset is still out of service", () => {
    expect(assetReleasedMessage(true)).toBe("It is still out of service.");
  });

  it("says only that custody was released when the state is unknown", () => {
    expect(assetReleasedMessage("unknown")).toBe("Custody was released.");
  });
});

describe("assetsReleasedMessage", () => {
  it("keeps saying the assets are available again when none is out of service", () => {
    expect(assetsReleasedMessage({ released: 3, stillOutOfService: 0 })).toBe(
      "These assets are available again."
    );
  });

  it("says a single released asset is still out of service", () => {
    expect(assetsReleasedMessage({ released: 1, stillOutOfService: 1 })).toBe(
      "It is still out of service."
    );
  });

  it("counts the released assets still out of service, singular and plural", () => {
    expect(assetsReleasedMessage({ released: 3, stillOutOfService: 1 })).toBe(
      "1 of them is still out of service."
    );
    expect(assetsReleasedMessage({ released: 3, stillOutOfService: 2 })).toBe(
      "2 of them are still out of service."
    );
  });
});

describe("kitReleasedMessage", () => {
  it("keeps saying the kit is available again when no member is out of service", () => {
    expect(kitReleasedMessage(0)).toBe("This kit is available again.");
  });

  it("says the kit still has an out-of-service asset, singular and plural", () => {
    expect(kitReleasedMessage(1)).toBe("It still has an out-of-service asset.");
    expect(kitReleasedMessage(2)).toBe("It still has 2 out-of-service assets.");
  });
});

describe("kitsReleasedMessage", () => {
  it("keeps saying the kits are available again when no member is out of service", () => {
    expect(
      kitsReleasedMessage({ released: 2, outOfServiceMembersPerKit: [] })
    ).toBe("These kits are available again.");
    expect(
      kitsReleasedMessage({ released: 1, outOfServiceMembersPerKit: [] })
    ).toBe("These kits are available again.");
  });

  it("words a single released kit as the kit page does", () => {
    expect(
      kitsReleasedMessage({ released: 1, outOfServiceMembersPerKit: [2] })
    ).toBe("It still has 2 out-of-service assets.");
  });

  it("counts the released kits that still have an out-of-service asset", () => {
    expect(
      kitsReleasedMessage({ released: 3, outOfServiceMembersPerKit: [1] })
    ).toBe("1 of them still has an out-of-service asset.");
    expect(
      kitsReleasedMessage({ released: 3, outOfServiceMembersPerKit: [1, 4] })
    ).toBe("2 of them still have an out-of-service asset.");
  });
});
