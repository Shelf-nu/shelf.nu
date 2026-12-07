/**
 * Tests for `createWebHandoffGuard`.
 *
 * @see {@link file://./web-handoff-guard.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createWebHandoffGuard } from "./web-handoff-guard";

/** A clock the test moves by hand. */
function fakeClock(start = 1_000_000) {
  let current = start;
  return {
    // why: real time would make the window depend on how fast the test runs.
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe("createWebHandoffGuard", () => {
  it("lets a link through that was never handed to the browser", () => {
    const guard = createWebHandoffGuard({ windowMs: 5000, ...fakeClock() });

    assert.equal(guard.bouncedBack("qr-1"), false);
  });

  it("catches the same link coming back while the browser is opening", () => {
    const clock = fakeClock();
    const guard = createWebHandoffGuard({ windowMs: 5000, now: clock.now });

    guard.handOff("qr-1");
    clock.advance(30);

    assert.equal(guard.bouncedBack("qr-1"), true);
  });

  it("lets the link through once the window has passed", () => {
    const clock = fakeClock();
    const guard = createWebHandoffGuard({ windowMs: 5000, now: clock.now });

    guard.handOff("qr-1");
    clock.advance(5001);

    assert.equal(guard.bouncedBack("qr-1"), false);
  });

  it("does not catch a different link", () => {
    const guard = createWebHandoffGuard({ windowMs: 5000, ...fakeClock() });

    guard.handOff("qr-1");

    assert.equal(guard.bouncedBack("qr-2"), false);
  });

  it("catches a bounce once, so a later scan of the same label opens again", () => {
    const clock = fakeClock();
    const guard = createWebHandoffGuard({ windowMs: 5000, now: clock.now });

    guard.handOff("qr-1");
    assert.equal(guard.bouncedBack("qr-1"), true);
    assert.equal(guard.bouncedBack("qr-1"), false);
  });

  it("forgets every hand-off when cleared", () => {
    const guard = createWebHandoffGuard({ windowMs: 5000, ...fakeClock() });

    guard.handOff("qr-1");
    guard.clear();

    assert.equal(guard.bouncedBack("qr-1"), false);
  });

  it("drops hand-offs older than the window when a new one is recorded", () => {
    const clock = fakeClock();
    const guard = createWebHandoffGuard({ windowMs: 5000, now: clock.now });

    guard.handOff("qr-1");
    clock.advance(6000);
    guard.handOff("qr-2");

    assert.equal(guard.size(), 1);
  });
});
