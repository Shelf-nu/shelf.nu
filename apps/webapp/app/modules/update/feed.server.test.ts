/**
 * Tests for the website updates feed reader: parsing, caching, failure
 * handling and the request timeout.
 *
 * @see {@link file://./feed.server.ts}
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "~/config/shelf.config";
import { Logger } from "~/utils/logger";
import {
  FEED_FRESH_MS,
  FEED_RETRY_MS,
  FEED_TIMEOUT_MS,
  getFeedUpdates,
  parseFeed,
  resetFeedCacheForTests,
} from "./feed.server";

const NOW = new Date("2026-06-15T12:00:00.000Z");
const FEED_URL = "https://example.com/updates/feed.json";

/** Builds a feed item with made-up content; overrides replace top-level fields. */
function feedItem(
  slug: string,
  overrides: Record<string, unknown> = {},
  shelf: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: `https://example.com/updates/${slug}`,
    url: `https://example.com/updates/${slug}`,
    title: `Test update ${slug}`,
    summary: "A made-up summary.",
    content_html: "<p>Not used in the app.</p>",
    date_published: "2026-06-01T00:00:00.000Z",
    _shelf: {
      inApp: true,
      appRoles: [],
      markdown: `Body of **${slug}**.`,
      ...shelf,
    },
    ...overrides,
  };
}

/** The four-item fixture: everyone, admins only, not in-app, no title. */
function fixtureFeed() {
  const untitled = feedItem("untitled");
  delete untitled.title;
  return {
    version: "https://jsonfeed.org/version/1.1",
    title: "Test feed",
    items: [
      feedItem("for-everyone", {
        external_url: "https://example.com/docs/for-everyone",
        image: "https://example.com/images/for-everyone.webp",
      }),
      feedItem("for-admins", {}, { appRoles: ["ADMIN", "OWNER"] }),
      feedItem("website-only", {}, { inApp: false }),
      untitled,
    ],
  };
}

/** A 200 JSON response with an ETag. */
function feedResponse(body: unknown, etag = '"v1"') {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/feed+json", ETag: etag },
  });
}

/** Headers the reader sent on the nth fetch call (0-based). */
function sentHeaders(fetchMock: ReturnType<typeof vi.fn>, call: number) {
  const init = fetchMock.mock.calls[call]?.[1] as RequestInit | undefined;
  return (init?.headers ?? {}) as Record<string, string>;
}

let fetchMock: ReturnType<typeof vi.fn>;
const originalFeedUrl = config.updates.feedUrl;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetFeedCacheForTests();
  config.updates.feedUrl = FEED_URL;
  // why: the feed is a network call
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  // why: keeps expected warnings out of the test output and lets tests assert them
  vi.spyOn(Logger, "warn").mockImplementation(() => {});
});

afterEach(() => {
  config.updates.feedUrl = originalFeedUrl;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("parseFeed", () => {
  it("keeps only inApp items and maps fields", () => {
    const updates = parseFeed(fixtureFeed());

    expect(updates).toHaveLength(2);
    expect(updates[0]).toEqual({
      id: "https://example.com/updates/for-everyone",
      title: "Test update for-everyone",
      markdown: "Body of **for-everyone**.",
      url: "https://example.com/docs/for-everyone",
      imageUrl: "https://example.com/images/for-everyone.webp",
      publishDate: new Date("2026-06-01T00:00:00.000Z"),
      targetRoles: [],
    });
    expect(updates[0].publishDate).toBeInstanceOf(Date);
    expect(updates[1]).toMatchObject({
      id: "https://example.com/updates/for-admins",
      url: null,
      imageUrl: null,
      targetRoles: ["ADMIN", "OWNER"],
    });
  });

  it("skips a malformed item and keeps the rest", () => {
    const updates = parseFeed({
      items: [
        feedItem("good"),
        feedItem("bad-date", { date_published: "not a date" }),
        feedItem("no-markdown", {}, { markdown: undefined }),
        "not an object",
      ],
    });

    expect(updates.map((update) => update.id)).toEqual([
      "https://example.com/updates/good",
    ]);
    expect(Logger.warn).toHaveBeenCalled();
  });

  it("drops unknown roles and hides items left with none", () => {
    const updates = parseFeed({
      items: [
        feedItem("only-unknown", {}, { appRoles: ["NOPE"] }),
        feedItem("mixed", {}, { appRoles: ["ADMIN", "NOPE"] }),
      ],
    });

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      id: "https://example.com/updates/mixed",
      targetRoles: ["ADMIN"],
    });
  });

  it("keeps only the first item when an id repeats", () => {
    const updates = parseFeed({
      items: [
        feedItem("same", { title: "First copy" }),
        feedItem("same", { title: "Second copy" }),
      ],
    });

    expect(updates.map((update) => update.title)).toEqual(["First copy"]);
  });

  it("skips an item whose link or image is not an http(s) URL", () => {
    const updates = parseFeed({
      items: [
        feedItem("script-link", { external_url: "javascript:alert(1)" }),
        feedItem("data-image", { image: "data:image/png;base64,AAAA" }),
        feedItem("relative-link", { external_url: "/docs/relative" }),
        feedItem("fine", { external_url: "https://example.com/docs/fine" }),
      ],
    });

    expect(updates.map((update) => update.url)).toEqual([
      "https://example.com/docs/fine",
    ]);
  });

  it("throws when the top level has no items array", () => {
    expect(() => parseFeed({})).toThrow();
    expect(() => parseFeed("<html>")).toThrow();
    expect(() => parseFeed(null)).toThrow();
  });
});

describe("getFeedUpdates", () => {
  it("caches for an hour", async () => {
    fetchMock
      .mockResolvedValueOnce(feedResponse(fixtureFeed(), '"etag-1"'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));

    const first = await getFeedUpdates();
    const second = await getFeedUpdates();

    expect(first).toHaveLength(2);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(FEED_URL);
    expect(sentHeaders(fetchMock, 0)["If-None-Match"]).toBeUndefined();

    vi.advanceTimersByTime(61 * 60 * 1000);
    const third = await getFeedUpdates();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentHeaders(fetchMock, 1)["If-None-Match"]).toBe('"etag-1"');
    expect(third).toEqual(first);
  });

  it("hides items dated in the future", async () => {
    fetchMock.mockResolvedValueOnce(
      feedResponse({
        items: [
          feedItem("published"),
          feedItem("scheduled", { date_published: "2026-06-15T12:30:00.000Z" }),
        ],
      })
    );

    const today = await getFeedUpdates();
    expect(today.map((update) => update.id)).toEqual([
      "https://example.com/updates/published",
    ]);

    /** Shown once its date passes, from the still-fresh cached copy, without a new request. */
    vi.setSystemTime(new Date("2026-06-15T12:45:00.000Z"));
    const later = await getFeedUpdates();
    expect(later).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns [] when the first fetch fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network down"));

    await expect(getFeedUpdates()).resolves.toEqual([]);
    expect(Logger.warn).toHaveBeenCalled();
  });

  it("returns [] when the first response is not ok", async () => {
    fetchMock.mockResolvedValueOnce(new Response("oops", { status: 503 }));

    await expect(getFeedUpdates()).resolves.toEqual([]);
  });

  it("serves the cached copy without waiting while a refresh is slow", async () => {
    fetchMock
      .mockResolvedValueOnce(feedResponse(fixtureFeed()))
      .mockImplementationOnce(() => new Promise<Response>(() => {}));

    const good = await getFeedUpdates();

    vi.advanceTimersByTime(FEED_FRESH_MS + 1);
    /** Resolves now, even though the refresh it started never answers. */
    await expect(getFeedUpdates()).resolves.toEqual(good);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the last good copy when the body is not a feed", async () => {
    fetchMock
      .mockResolvedValueOnce(feedResponse(fixtureFeed()))
      .mockResolvedValueOnce(
        new Response("<html>Bad gateway</html>", { status: 200 })
      )
      .mockResolvedValueOnce(feedResponse({}));

    const good = await getFeedUpdates();
    expect(good).toHaveLength(2);

    vi.advanceTimersByTime(FEED_FRESH_MS + 1);
    await expect(getFeedUpdates()).resolves.toEqual(good);

    vi.advanceTimersByTime(FEED_FRESH_MS + 1);
    await expect(getFeedUpdates()).resolves.toEqual(good);

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("times out after 3s", async () => {
    /** The request's abort signal, captured when the reader calls fetch. */
    const seen: { signal?: AbortSignal | null } = {};
    fetchMock.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>(() => {
          seen.signal = init?.signal;
        })
    );

    const pending = getFeedUpdates();
    await vi.advanceTimersByTimeAsync(FEED_TIMEOUT_MS - 1);
    expect(seen.signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(seen.signal?.aborted).toBe(true);
    await expect(pending).resolves.toEqual([]);
  });

  it("waits FEED_RETRY_MS after a failed fetch before asking again", async () => {
    fetchMock
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(feedResponse(fixtureFeed()));

    await expect(getFeedUpdates()).resolves.toEqual([]);

    vi.advanceTimersByTime(FEED_RETRY_MS - 1);
    await expect(getFeedUpdates()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    /** The retry runs in the background: this call starts it, the next one sees it. */
    await getFeedUpdates();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () =>
      expect(await getFeedUpdates()).toHaveLength(2)
    );
  });

  it("keeps the cached items on a 304", async () => {
    fetchMock
      .mockResolvedValueOnce(feedResponse(fixtureFeed(), '"etag-1"'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));

    const first = await getFeedUpdates();
    expect(first).toHaveLength(2);

    vi.advanceTimersByTime(FEED_FRESH_MS + 1);
    await getFeedUpdates();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    expect(sentHeaders(fetchMock, 1)["If-None-Match"]).toBe('"etag-1"');

    /**
     * The request clears its timeout timer once it settles; after that one
     * more tick lets the refresh store what the 304 left behind.
     */
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
    await vi.advanceTimersByTimeAsync(0);
    await expect(getFeedUpdates()).resolves.toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("with no copy and waitForFirstFetch false, returns [] at once and fills the copy for later", async () => {
    let respond: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        })
    );

    /** Resolves even though the website has not answered yet. */
    await expect(getFeedUpdates({ waitForFirstFetch: false })).resolves.toEqual(
      []
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    respond(feedResponse(fixtureFeed()));
    await vi.waitFor(async () =>
      expect(await getFeedUpdates({ waitForFirstFetch: false })).toHaveLength(2)
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shares one in-flight fetch", async () => {
    let respond: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        })
    );

    const first = getFeedUpdates();
    const second = getFeedUpdates();
    respond(feedResponse(fixtureFeed()));

    const [a, b] = await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toHaveLength(2);
    expect(b).toEqual(a);
  });
});
