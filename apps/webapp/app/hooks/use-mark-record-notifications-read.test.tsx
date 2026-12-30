/**
 * Tests for the hook a record's page uses to mark the reader's notifications
 * about it read: it posts the ids the page lists to the action route once the
 * page shows, only when there is something to mark, and a call that fails
 * never takes the page away.
 *
 * Run in a real router, whose loader stands in for the activity page's.
 *
 * @see {@link file://./use-mark-record-notifications-read.ts}
 */
import { act, render, screen } from "@testing-library/react";
import {
  createRoutesStub,
  useLoaderData,
  useNavigate,
  useRevalidator,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMarkRecordNotificationsRead } from "./use-mark-record-notifications-read";

// why: the call goes to the server; each test answers it
const fetchMock = vi.fn<typeof fetch>();

const marked = () =>
  Promise.resolve(Response.json({ error: null, marked: 1 }, { status: 200 }));

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(marked);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Lets pending promises, loads and effects settle. */
const settle = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

/**
 * Opens a booking's activity page. Its loader sends `lists` one after the
 * other as the reader's unread ids, and then keeps sending the last one.
 */
async function openActivity(...lists: string[][]) {
  const loads = vi.fn();
  const router: { reload?: () => Promise<void>; open?: (id: string) => void } =
    {};
  const Stub = createRoutesStub([
    {
      path: "/:bookingId/activity",
      loader: ({ params }) => {
        loads();
        const index = Math.min(loads.mock.calls.length, lists.length) - 1;
        return { bookingId: params.bookingId, unread: lists[index] };
      },
      HydrateFallback: () => null,
      ErrorBoundary: () => <p>Error screen</p>,
      Component: function Activity() {
        const { bookingId, unread } = useLoaderData<{
          bookingId: string;
          unread: string[];
        }>();
        const navigate = useNavigate();
        router.reload = useRevalidator().revalidate;
        router.open = (id) => void navigate(`/${id}/activity`);
        useMarkRecordNotificationsRead({ bookingId, notificationIds: unread });
        return <p>The comments</p>;
      },
    },
  ]);
  render(<Stub initialEntries={["/booking-1/activity"]} />);
  await settle();
  return {
    loads,
    reload: async () => {
      await act(async () => {
        await router.reload?.();
      });
      await settle();
    },
    openBooking: async (id: string) => {
      act(() => router.open?.(id));
      await settle();
    },
  };
}

/** The ids of each mark-read call, in order. */
const postedIds = () =>
  fetchMock.mock.calls.map(([, init]) => [
    ...(init?.body as URLSearchParams).values(),
  ]);

describe("useMarkRecordNotificationsRead", () => {
  it("posts the ids the page lists to the mark-read action, never the booking, then loads the page again", async () => {
    const { loads } = await openActivity(["n-1", "n-2"], []);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/notifications/mark-record-read");
    expect(init?.method).toBe("POST");
    expect([...(init?.body as URLSearchParams).entries()]).toEqual([
      ["notificationIds[0]", "n-1"],
      ["notificationIds[1]", "n-2"],
    ]);
    expect(loads).toHaveBeenCalledTimes(2);
  });

  it("posts nothing when there is nothing to mark", async () => {
    await openActivity([]);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not post the same ids again, while the call runs or after a success", async () => {
    let answer: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        answer = resolve;
      })
    );
    // The same ids in another order, as a loader answer may carry them.
    const { reload } = await openActivity(["n-1", "n-2"], ["n-2", "n-1"]);

    await reload();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    answer(await marked());
    await settle();
    await reload();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("posts again when a new mention arrives while the page is open", async () => {
    const { reload } = await openActivity(["n-1"], [], ["n-2"]);

    await reload();

    expect(postedIds()).toEqual([["n-1"], ["n-2"]]);
  });

  it("posts a different mention that replaces the acknowledged one, though as many are unread", async () => {
    // n-1 is acknowledged; before the page loads again n-2 arrives, so the
    // next loader answer still lists one unread notification.
    await openActivity(["n-1"], ["n-2"], []);

    expect(postedIds()).toEqual([["n-1"], ["n-2"]]);
  });

  it.each([
    [
      "never gets an answer",
      () => Promise.reject(new TypeError("Failed to fetch")),
    ],
    [
      "is answered by a gateway error",
      () => Promise.resolve(new Response("Bad gateway", { status: 502 })),
    ],
    [
      "is refused",
      () =>
        Promise.resolve(
          Response.json({ error: { message: "no" } }, { status: 500 })
        ),
    ],
  ])(
    "keeps the comments on screen when the call %s, and does not try again there",
    async (_name, answer) => {
      fetchMock.mockImplementation(answer);
      const { loads, reload } = await openActivity(["n-1"], ["n-1", "n-2"]);

      expect(screen.getByText("The comments")).toBeInTheDocument();
      expect(screen.queryByText("Error screen")).toBeNull();
      // Nothing was marked, so nothing is loaded again.
      expect(loads).toHaveBeenCalledTimes(1);

      await reload();
      expect(postedIds()).toEqual([["n-1"]]);
    }
  );

  it("posts for the next booking after a call for another booking failed", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { openBooking } = await openActivity(["n-1"], ["n-9"], []);

    // The activity tab stays mounted while the booking changes.
    await openBooking("booking-2");

    expect(postedIds()).toEqual([["n-1"], ["n-9"]]);
  });
});
