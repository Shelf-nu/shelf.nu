/**
 * Tests for the shared barcode value rules, run with the node test runner.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BarcodeType } from "./types";
import {
  getExternalQrValueWarning,
  normalizeBarcodeValue,
  shouldWarnLongBarcode,
  validateBarcodeValue,
} from "./validation";

describe("EAN13", () => {
  it("accepts valid values", () => {
    assert.equal(validateBarcodeValue("EAN13", "9780201379624"), null);
    assert.equal(validateBarcodeValue("EAN13", "1234567890128"), null);
  });

  it("rejects an invalid check digit", () => {
    assert.match(
      validateBarcodeValue("EAN13", "1234567890123") ?? "",
      /invalid check digit/
    );
  });

  it("rejects wrong lengths", () => {
    assert.match(
      validateBarcodeValue("EAN13", "123456789012") ?? "",
      /exactly 13 digits/
    );
    assert.match(
      validateBarcodeValue("EAN13", "12345678901234") ?? "",
      /exactly 13 digits/
    );
  });

  it("rejects non-numeric values", () => {
    for (const v of ["123456789012A", "1234567890-23", "1234567890 23"]) {
      assert.match(
        validateBarcodeValue("EAN13", v) ?? "",
        /only numeric digits/
      );
    }
  });

  it("rejects an empty value", () => {
    assert.match(validateBarcodeValue("EAN13", "") ?? "", /required/);
  });
});

describe("Code128", () => {
  it("applies length and character rules", () => {
    assert.equal(
      validateBarcodeValue("Code128", "ABC"),
      "Code128 barcode must be at least 4 characters"
    );
    assert.equal(
      validateBarcodeValue("Code128", "A".repeat(41)),
      "Code128 barcode too long (max 40 characters)"
    );
    assert.equal(
      validateBarcodeValue("Code128", "ABCé"),
      "Code128 barcode contains invalid characters"
    );
    assert.equal(validateBarcodeValue("Code128", "ABC-1234"), null);
  });
});

describe("Code39", () => {
  it("applies length and character rules", () => {
    assert.equal(
      validateBarcodeValue("Code39", "abc123"),
      "Code39 barcode must contain only uppercase letters (A-Z) and numbers (0-9)"
    );
    assert.equal(validateBarcodeValue("Code39", "ABC123"), null);
    assert.equal(
      validateBarcodeValue("Code39", "A".repeat(44)),
      "Code39 barcode too long (max 43 characters)"
    );
  });
});

describe("DataMatrix", () => {
  it("applies length rules and allows printable ASCII", () => {
    assert.equal(
      validateBarcodeValue("DataMatrix", "ABC"),
      "DataMatrix barcode must be at least 4 characters"
    );
    assert.equal(
      validateBarcodeValue("DataMatrix", "A".repeat(101)),
      "DataMatrix barcode too long (max 100 characters)"
    );
    assert.equal(validateBarcodeValue("DataMatrix", "LOT 42/A"), null);
  });
});

describe("ExternalQR", () => {
  it("requires data and caps its length", () => {
    assert.equal(
      validateBarcodeValue("ExternalQR", "   "),
      "External QR data is required"
    );
    assert.equal(
      validateBarcodeValue("ExternalQR", "A".repeat(2049)),
      "External QR data too long (max 2048 characters)"
    );
    assert.equal(
      validateBarcodeValue("ExternalQR", "https://example.com/x"),
      null
    );
  });
});

describe("validateBarcodeValue", () => {
  it("reports an unknown type", () => {
    assert.equal(
      validateBarcodeValue("Nope" as BarcodeType, "x"),
      "Unknown barcode type"
    );
  });
});

describe("normalizeBarcodeValue", () => {
  it("uppercases linear and Data Matrix values", () => {
    assert.equal(normalizeBarcodeValue("Code39", "abc123"), "ABC123");
  });

  it("preserves ExternalQR case", () => {
    assert.equal(
      normalizeBarcodeValue("ExternalQR", "https://Example.com/a"),
      "https://Example.com/a"
    );
  });
});

describe("shouldWarnLongBarcode", () => {
  it("warns only for Code128 values over 30 characters", () => {
    assert.equal(shouldWarnLongBarcode("Code128", "A".repeat(31)), true);
    assert.equal(shouldWarnLongBarcode("Code128", "A".repeat(30)), false);
    assert.equal(shouldWarnLongBarcode("Code39", "A".repeat(31)), false);
  });
});

describe("getExternalQrValueWarning", () => {
  it("warns for bare web addresses", () => {
    for (const value of [
      "example.com/abc",
      "www.example.com",
      "shop.example.co.uk/item?id=1",
      "example.com:8080/x",
    ]) {
      const warning = getExternalQrValueWarning(value) ?? "";
      assert.ok(warning.includes(`"${value}"`), value);
      assert.ok(warning.includes("https://"), value);
    }
  });

  it("stays silent for everything else", () => {
    for (const value of [
      "https://example.com/abc",
      "http://x.io",
      "mailto:a@b.com",
      "INV.2024",
      "v1.5",
      "ROOM.A",
      "ABC-123",
      "localhost:3000",
      "some text with spaces",
      "",
    ]) {
      assert.equal(
        getExternalQrValueWarning(value),
        null,
        JSON.stringify(value)
      );
    }
  });
});
