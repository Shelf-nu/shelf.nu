/**
 * Tests for the picker's late-units note.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * The fixtures have the shape `GET /api/mobile/bookings/available-models`
 * sends for a model, which its route test pins on the server side.
 *
 * @see ./model-units-not-returned.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { modelLateUnitsNote } from "./model-units-not-returned";

/** A model as the picker endpoint sends it to a member who sees all bookings. */
const model = {
  id: "m-1",
  name: "Dell XPS",
  total: 3,
  available: 3,
  namedNotInCustody: 0,
  inCustody: 0,
  reservedConcrete: 0,
  reservedViaRequest: 0,
  notReturned: {
    count: 1,
    bookings: [{ id: "late", name: "Late shoot", units: 1 }],
  },
};

test("a model with a late unit says so and names the booking it was sent", () => {
  assert.deepEqual(modelLateUnitsNote(model), {
    label: "1 not returned yet",
    sentence:
      "1 of the available units is still out on a booking that should have ended: Late shoot. It is expected back before this booking starts.",
    needed: false,
  });
});

test("a member who was sent no bookings gets the count alone", () => {
  const note = modelLateUnitsNote({
    ...model,
    notReturned: { count: 2, bookings: [] },
  });
  assert.equal(
    note?.sentence,
    "2 of the available units are still out on a booking that should have ended. They are expected back before this booking starts."
  );
});

test("the note says the reservation needs the late unit once it takes all that are back", () => {
  // Three free, one late: a reservation of two fits the units on the shelf.
  assert.equal(
    modelLateUnitsNote(model, { quantity: 2, fulfilledQuantity: 0 })?.needed,
    false
  );
  const note = modelLateUnitsNote(model, { quantity: 3, fulfilledQuantity: 0 });
  assert.equal(note?.needed, true);
  assert.match(
    note?.sentence ?? "",
    /This reservation needs it back before it starts\.$/
  );
});

test("units the booking holds by name count against the units that are back", () => {
  // Two named units plus one unassigned reserved unit take all three.
  const note = modelLateUnitsNote(
    { ...model, namedNotInCustody: 2 },
    { quantity: 3, fulfilledQuantity: 2 }
  );
  assert.equal(note?.needed, true);
});

test("a model the booking has not reserved never needs the late units", () => {
  // The booking holds all three by name, but reserves none by model: there is
  // no reservation for the note to speak of.
  const note = modelLateUnitsNote({ ...model, namedNotInCustody: 3 });
  assert.equal(note?.needed, false);
  assert.match(
    note?.sentence ?? "",
    /It is expected back before this booking starts\.$/
  );
});

test("no note when nothing is late, or the server sent no late units", () => {
  assert.equal(
    modelLateUnitsNote({
      ...model,
      notReturned: { count: 0, bookings: [] },
    }),
    null
  );
  const { notReturned: _notReturned, ...olderServerModel } = model;
  assert.equal(modelLateUnitsNote(olderServerModel), null);
});
