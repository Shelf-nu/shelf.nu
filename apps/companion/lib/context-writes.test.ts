/**
 * Tests for the counter that decides which read of the scanner's booking
 * context may be stored.
 *
 * @see {@link file://./context-writes.ts}
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { createContextWrites } from "./context-writes";

test("the first read is stored", () => {
  const writes = createContextWrites();
  assert.equal(writes.accept(writes.begin()), true);
});

test("of two overlapping reads, the one that started later wins when it answers last", () => {
  const writes = createContextWrites();
  const older = writes.begin();
  const newer = writes.begin();
  assert.equal(writes.accept(older), true);
  assert.equal(writes.accept(newer), true);
});

test("of two overlapping reads, the one that started earlier is dropped when it answers last", () => {
  const writes = createContextWrites();
  const older = writes.begin();
  const newer = writes.begin();
  assert.equal(writes.accept(newer), true);
  assert.equal(writes.accept(older), false);
});

test("a read that started before a local write is not stored", () => {
  const writes = createContextWrites();
  const read = writes.begin();
  writes.write();
  assert.equal(writes.accept(read), false);
  // A read started after the write is.
  assert.equal(writes.accept(writes.begin()), true);
});

test("a write with no read in flight leaves the next read storable", () => {
  const writes = createContextWrites();
  writes.write();
  assert.equal(writes.accept(writes.begin()), true);
});
