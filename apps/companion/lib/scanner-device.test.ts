/**
 * Tests for the handheld scanner list: which devices the Scan tab offers
 * scanner mode on.
 *
 * @see {@link file://./scanner-device.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HANDHELD_SCANNER_MAKERS, isHandheldScanner } from "./scanner-device";

describe("isHandheldScanner", () => {
  it("matches rugged handhelds by the maker Android reports", () => {
    const handhelds = [
      // Zebra TC52, TC52X, TC56
      { manufacturer: "Zebra Technologies", brand: "Zebra" },
      // Honeywell EDA52, CT40
      { manufacturer: "Honeywell", brand: "Honeywell" },
      // Datalogic Memor 11
      { manufacturer: "Datalogic", brand: "Datalogic" },
      { manufacturer: "UROVO", brand: "UROVO" },
      { manufacturer: "Point Mobile Co., Ltd.", brand: "PM" },
      { manufacturer: "Motorola Solutions", brand: "MotorolaSolutions" },
    ];
    for (const device of handhelds) {
      assert.equal(
        isHandheldScanner({ os: "android", ...device }),
        true,
        device.manufacturer
      );
    }
  });

  it("matches on the brand when the manufacturer is a contract maker", () => {
    assert.equal(
      isHandheldScanner({ os: "android", manufacturer: "OEM", brand: "Zebra" }),
      true
    );
  });

  it("leaves phones alone, rugged or not", () => {
    const phones = [
      { manufacturer: "Google", brand: "google" },
      { manufacturer: "samsung", brand: "samsung" },
      // Motorola phones are not Motorola Solutions handhelds.
      { manufacturer: "motorola", brand: "motorola" },
      { manufacturer: "Cat", brand: "Cat" },
    ];
    for (const device of phones) {
      assert.equal(
        isHandheldScanner({ os: "android", ...device }),
        false,
        device.manufacturer
      );
    }
  });

  it("matches whole words only", () => {
    assert.equal(
      isHandheldScanner({ os: "android", manufacturer: "Zebrafish Labs" }),
      false
    );
  });

  it("never matches on iOS", () => {
    assert.equal(
      isHandheldScanner({ os: "ios", manufacturer: "Zebra", brand: "Zebra" }),
      false
    );
  });

  it("copes with a device that reports nothing", () => {
    assert.equal(
      isHandheldScanner({
        os: "android",
        manufacturer: null,
        brand: undefined,
      }),
      false
    );
  });

  it("keeps the list lower case, so matching never misses on case", () => {
    for (const maker of HANDHELD_SCANNER_MAKERS) {
      assert.equal(maker, maker.toLowerCase());
    }
  });
});
