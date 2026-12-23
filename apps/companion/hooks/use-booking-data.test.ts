/**
 * Tests for the booking screen's loader: which load ends the skeleton when
 * loads overlap, and what a workspace switch does to a load error.
 *
 * Runs under `node --test` with module mocks, so the hook renders in a plain
 * React test tree without native modules.
 *
 * @see {@link file://./use-booking-data.ts}
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { before, beforeEach, describe, it, mock } from "node:test";
import { act, createElement, useEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";

const lib = (path: string) =>
  pathToFileURL(join(__dirname, "..", "lib", path)).href;

/** One request the fake server holds until the test answers it. */
type HeldRequest = {
  orgId: string;
  answer: (name: string) => void;
  fail: (message: string) => void;
};

/** Every booking request, in the order the hook sent them. */
const requests: HeldRequest[] = [];

// why: the API layer reaches the network through Supabase. The fake holds
// each request so the test decides when, and in what order, they answer.
mock.module(lib("api.ts"), {
  namedExports: {
    api: {
      booking: (bookingId: string, orgId: string) =>
        new Promise((resolve) => {
          requests.push({
            orgId,
            answer: (name) =>
              resolve({
                data: { booking: { id: bookingId, name } },
                error: null,
              }),
            fail: (message) => resolve({ data: null, error: message }),
          });
        }),
    },
  },
});

// why: announcements go to the native screen reader.
mock.module(lib("a11y.ts"), {
  namedExports: { announce: () => {} },
});

// why: haptics are native; their timing is not under test.
mock.module("expo-haptics", {
  namedExports: {
    impactAsync: () => {},
    ImpactFeedbackStyle: { Light: "light" },
  },
});

// why: focus belongs to the native navigator. The screen stays focused in
// these tests, and a focused screen runs its focus callback again whenever
// the callback changes, which an effect on it reproduces.
mock.module("expo-router", {
  namedExports: {
    useFocusEffect: (callback: () => void) => {
      useEffect(() => callback(), [callback]);
    },
  },
});

let useBookingData: typeof import("./use-booking-data").useBookingData;

before(async () => {
  ({ useBookingData } = await import("./use-booking-data"));
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  requests.length = 0;
});

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** One stable workspace object per id, as the org context hands out. */
const workspaces = {
  org_a: { id: "org_a", roles: [] },
  org_b: { id: "org_b", roles: [] },
} as unknown as Record<
  "org_a" | "org_b",
  Parameters<typeof useBookingData>[0]["currentOrg"]
>;

const applyLoaded = () => {};

/** Renders the hook for one booking and lets the test switch workspace. */
function renderLoader(org: "org_a" | "org_b") {
  const latest: { current: ReturnType<typeof useBookingData> | null } = {
    current: null,
  };
  function Probe({ orgId }: { orgId: "org_a" | "org_b" }) {
    latest.current = useBookingData({
      id: "booking_1",
      currentOrg: workspaces[orgId],
      applyLoaded,
    });
    return null;
  }
  let tree: ReactTestRenderer | null = null;
  act(() => {
    tree = create(createElement(Probe, { orgId: org }));
  });
  return {
    latest,
    switchTo: (orgId: "org_a" | "org_b") =>
      act(() => {
        tree!.update(createElement(Probe, { orgId }));
      }),
  };
}

/**
 * The booking on screen. A call, so an assertion on it does not narrow the
 * next read after the hook has rendered again.
 */
const bookingOn = (latest: {
  current: ReturnType<typeof useBookingData> | null;
}) => latest.current!.booking;

describe("loading a booking while loads overlap", () => {
  it("keeps the skeleton when an overtaken load answers", async () => {
    const { latest } = renderLoader("org_a");
    assert.equal(requests.length, 1);
    // A reload (after an action, say) overtakes the focus load.
    act(() => {
      void latest.current!.fetchBooking();
    });
    assert.equal(requests.length, 2);

    await act(async () => {
      requests[0].answer("ZZ Old answer");
      await settle();
    });
    assert.equal(latest.current!.isLoading, true);
    assert.equal(latest.current!.booking, null);
  });

  it("ends the skeleton with the newest answer", async () => {
    const { latest } = renderLoader("org_a");
    act(() => {
      void latest.current!.fetchBooking();
    });
    await act(async () => {
      requests[1].answer("ZZ Newest answer");
      await settle();
    });
    assert.equal(latest.current!.isLoading, false);
    assert.equal(latest.current!.booking?.name, "ZZ Newest answer");

    // The overtaken load answering after it changes nothing.
    await act(async () => {
      requests[0].answer("ZZ Old answer");
      await settle();
    });
    assert.equal(latest.current!.booking?.name, "ZZ Newest answer");
  });
});

describe("a failed reload", () => {
  it("keeps the booking on screen with its error, in this workspace", async () => {
    const { latest } = renderLoader("org_a");
    await act(async () => {
      requests[0].answer("ZZ Booking");
      await settle();
    });
    await act(async () => {
      void latest.current!.fetchBooking();
      await settle();
    });
    await act(async () => {
      requests[1].fail("Network request failed");
      await settle();
    });
    assert.equal(bookingOn(latest)?.name, "ZZ Booking");
    assert.equal(latest.current!.error, "Network request failed");
    assert.equal(latest.current!.heldBooking.recordOrgId, "org_a");
    assert.equal(latest.current!.heldBooking.currentOrgId, "org_a");
  });
});

describe("a workspace switch", () => {
  it("away and back clears the load error and loads again", async () => {
    const { latest, switchTo } = renderLoader("org_a");
    await act(async () => {
      requests[0].answer("ZZ Booking in A");
      await settle();
    });

    switchTo("org_b");
    assert.equal(requests.at(-1)!.orgId, "org_b");
    await act(async () => {
      requests.at(-1)!.fail("Booking not found");
      await settle();
    });
    assert.equal(latest.current!.error, "Booking not found");

    const sentBefore = requests.length;
    switchTo("org_a");
    // The error answered for the workspace left behind: it is gone at once,
    // and the booking loads again for the workspace now selected.
    assert.equal(latest.current!.error, null);
    assert.equal(requests.length, sentBefore + 1);
    assert.equal(requests.at(-1)!.orgId, "org_a");
  });
});
