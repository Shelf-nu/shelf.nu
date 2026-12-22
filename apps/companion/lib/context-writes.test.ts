/**
 * Tests for the write counter that keeps an older read from being stored over
 * a newer write.
 *
 * @see {@link file://./context-writes.ts}
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { createContextWrites } from "./context-writes";

test("a read with no write since it started is stored", () => {
  const writes = createContextWrites();
  const read = writes.begin();
  assert.equal(writes.accept(read), true);
});

test("a read that started before a local write is not stored", () => {
  const writes = createContextWrites();
  const read = writes.begin();
  writes.write();
  assert.equal(writes.accept(read), false);
  // A read started after the write is.
  assert.equal(writes.accept(writes.begin()), true);
});

test("a stored read makes reads started before it stale", () => {
  const writes = createContextWrites();
  const older = writes.begin();
  const newer = writes.begin();
  assert.equal(writes.accept(newer), true);
  assert.equal(writes.accept(older), false);
});
