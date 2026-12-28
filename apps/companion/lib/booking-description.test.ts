/**
 * Tests for the booking description length rule.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths. The screens
 * themselves cannot mount here, so the last tests read their source.
 *
 * @see ./booking-description.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

import {
  BOOKING_DESCRIPTION_TOO_LONG_MESSAGE,
  isBookingDescriptionTooLong,
} from "./booking-description";

test("a description of exactly 5,000 characters can be saved", () => {
  assert.equal(isBookingDescriptionTooLong("a".repeat(5000)), false);
});

test("a description of 5,001 characters cannot be saved", () => {
  assert.equal(isBookingDescriptionTooLong("a".repeat(5001)), true);
});

test("a line break typed on the web counts once", () => {
  assert.equal(isBookingDescriptionTooLong("\r\n".repeat(5000)), false);
  assert.equal(isBookingDescriptionTooLong("\r\n".repeat(5001)), true);
});

test("a stored description over the limit does not block a save that leaves it alone", () => {
  const stored = "a".repeat(6000);
  assert.equal(isBookingDescriptionTooLong(stored, stored), false);
});

test("a stored description over the limit must be brought under it once it is edited", () => {
  const stored = "a".repeat(6000);
  assert.equal(isBookingDescriptionTooLong("a".repeat(5999), stored), true);
  assert.equal(isBookingDescriptionTooLong("a".repeat(5000), stored), false);
});

test("the message reads the same as the web's", () => {
  assert.equal(
    BOOKING_DESCRIPTION_TOO_LONG_MESSAGE,
    "Description must be 5,000 characters or fewer"
  );
});

/** Every node of one kind in a booking screen's source. */
function nodesIn<T extends ts.Node>(
  screen: "new" | "edit",
  isKind: (node: ts.Node) => node is T
): T[] {
  const file = join(__dirname, `../app/(tabs)/bookings/${screen}.tsx`);
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (isKind(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(
    ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    )
  );
  return found;
}

for (const screen of ["new", "edit"] as const) {
  test(`the Description field on the ${screen} booking screen has no hard cap`, () => {
    const fields = nodesIn(screen, ts.isJsxSelfClosingElement)
      .filter((element) => element.tagName.getText() === "TextInput")
      .map((element) => element.attributes.properties.map((p) => p.getText()))
      .filter((props) => props.includes('accessibilityLabel="Description"'));
    assert.equal(fields.length, 1, "one Description field");
    // On Android a cap cuts a longer stored text, and a save then loses it.
    assert.deepEqual(
      fields[0].filter((prop) => prop.startsWith("maxLength")),
      []
    );
  });
}

test("the edit booking screen compares the description with the stored one", () => {
  const calls = nodesIn("edit", ts.isCallExpression)
    .filter((c) => c.expression.getText() === "isBookingDescriptionTooLong")
    .map((c) => c.arguments.map((argument) => argument.getText()));
  assert.deepEqual(calls, [["description", "snap?.description"]]);
});
