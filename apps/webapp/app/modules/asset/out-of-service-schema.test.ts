/**
 * What a member may send when taking an asset out of service: the reason and
 * the optional expected-back date, shared by the web forms, the web actions
 * and the mobile route.
 *
 * @see {@link file://./out-of-service-schema.ts}
 */
import type { z } from "zod";
import {
  BulkOutOfServiceSchema,
  TakeOutOfServiceSchema,
  outOfServiceReasonSchema,
  outOfServiceUntilSchema,
} from "./out-of-service-schema";

/** The first error message for `input`, or null when it parses. */
function firstError(schema: z.ZodType, input: unknown): string | null {
  const result = schema.safeParse(input);
  return result.success ? null : result.error.issues[0]?.message ?? "";
}

describe("outOfServiceReasonSchema", () => {
  it("keeps a reason as one trimmed line", () => {
    expect(
      outOfServiceReasonSchema.parse("  Cracked lens,\n  sent for   repair ")
    ).toBe("Cracked lens, sent for repair");
  });

  it("reads a NUL character as a space, which Postgres text cannot store", () => {
    expect(outOfServiceReasonSchema.parse("Cracked\u0000\u0000lens")).toBe(
      "Cracked lens"
    );
    expect(firstError(outOfServiceReasonSchema, "\u0000ab\u0000")).toBe(
      "Give a reason of at least 3 characters."
    );
  });

  it("strips Markdoc delimiters before it counts the length", () => {
    expect(outOfServiceReasonSchema.parse("{% Broken %}")).toBe("Broken");
    expect(firstError(outOfServiceReasonSchema, "{% %}")).toBe(
      "Give a reason of at least 3 characters."
    );
  });

  it("refuses a reason that is too short, too long or missing", () => {
    expect(firstError(outOfServiceReasonSchema, "ab")).toBe(
      "Give a reason of at least 3 characters."
    );
    expect(firstError(outOfServiceReasonSchema, "a".repeat(201))).toBe(
      "Keep the reason to 200 characters or fewer."
    );
    expect(outOfServiceReasonSchema.parse("a".repeat(200))).toHaveLength(200);
    expect(firstError(outOfServiceReasonSchema, undefined)).toBe(
      "Say why the asset is out of service."
    );
  });
});

describe("outOfServiceUntilSchema", () => {
  it("reads blank, absent and null as no date", () => {
    expect(outOfServiceUntilSchema.parse("")).toBeNull();
    expect(outOfServiceUntilSchema.parse("   ")).toBeNull();
    expect(outOfServiceUntilSchema.parse(undefined)).toBeNull();
    expect(outOfServiceUntilSchema.parse(null)).toBeNull();
  });

  it("keeps a real calendar date as written, past dates included", () => {
    expect(outOfServiceUntilSchema.parse("2026-12-15")).toBe("2026-12-15");
    expect(outOfServiceUntilSchema.parse(" 2028-02-29 ")).toBe("2028-02-29");
    // Already passed: the asset then reads as overdue.
    expect(outOfServiceUntilSchema.parse("2020-01-01")).toBe("2020-01-01");
  });

  it.each([
    "2026-02-30",
    "2026-13-01",
    "2027-02-29",
    "15/12/2026",
    "2026-12-15T00:00:00Z",
  ])("refuses %s", (input) => {
    expect(firstError(outOfServiceUntilSchema, input)).toBe(
      "Enter the expected back date as a real date (YYYY-MM-DD)."
    );
  });
});

describe("TakeOutOfServiceSchema", () => {
  it("parses the web form's fields", () => {
    expect(
      TakeOutOfServiceSchema.parse({ reason: "Broken hinge", until: "" })
    ).toEqual({ reason: "Broken hinge", until: null });
  });
});

describe("BulkOutOfServiceSchema", () => {
  it("takes a reason and a date only for a take-out", () => {
    expect(
      BulkOutOfServiceSchema.parse({
        intent: "take-out-of-service",
        assetIds: ["a1"],
        reason: "Annual inspection",
        until: "2026-12-15",
      })
    ).toEqual({
      intent: "take-out-of-service",
      assetIds: ["a1"],
      reason: "Annual inspection",
      until: "2026-12-15",
    });
    expect(
      BulkOutOfServiceSchema.parse({
        intent: "put-back-in-service",
        assetIds: ["a1", "a2"],
      })
    ).toEqual({ intent: "put-back-in-service", assetIds: ["a1", "a2"] });
  });

  it("refuses a take-out without a reason and an empty selection", () => {
    expect(
      BulkOutOfServiceSchema.safeParse({
        intent: "take-out-of-service",
        assetIds: ["a1"],
      }).success
    ).toBe(false);
    expect(
      BulkOutOfServiceSchema.safeParse({
        intent: "put-back-in-service",
        assetIds: [],
      }).success
    ).toBe(false);
  });
});
