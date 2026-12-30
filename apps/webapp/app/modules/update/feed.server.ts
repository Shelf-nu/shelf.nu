/**
 * Website Updates Feed Reader
 *
 * Reads Shelf's product updates from the website's JSON Feed 1.1
 * (`config.updates.feedUrl`) and turns its in-app items into `FeedUpdate`s.
 *
 * The feed is a network dependency on every authenticated page load (the
 * sidebar shows an unread count), so this reader:
 * - keeps one copy in memory per server process and refetches at most once an
 *   hour, sending the last `ETag` as `If-None-Match` so an unchanged feed
 *   costs a 304;
 * - gives up on a request after 3 seconds;
 * - keeps serving the last good copy when the website is down, slow or answers
 *   with something that is not a feed, and serves `[]` when it never had one;
 * - shares one in-flight request between concurrent callers;
 * - never throws to its callers.
 *
 * Items dated in the future are filtered out at read time, so a scheduled
 * update appears on its date without waiting for a refetch.
 *
 * @see {@link file://./types.ts} for `FeedUpdate`
 * @see {@link file://./source.server.ts} which picks the feed or the `Update` table
 * @see {@link file://./../../config/shelf.config.ts} for `config.updates`
 */
import { OrganizationRoles } from "@prisma/client";
import { z } from "zod";
import { config } from "~/config/shelf.config";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import type { FeedUpdate } from "./types";

export type { FeedUpdate } from "./types";

/** How long a request to the feed may take, body included, before it is abandoned. */
export const FEED_TIMEOUT_MS = 3000;

/** How long a fetched copy is served before the feed is asked again. */
export const FEED_FRESH_MS = 60 * 60 * 1000;

/**
 * How long to wait before asking again after a failed request. Shorter than
 * `FEED_FRESH_MS` so a cold server that missed the feed recovers soon, long
 * enough that a website outage does not add a 3 second wait to every request.
 */
export const FEED_RETRY_MS = 5 * 60 * 1000;

/** Every role a feed item may target. Anything else in `appRoles` is ignored. */
const KNOWN_ROLES = new Set<string>(Object.values(OrganizationRoles));

/** Type guard for role strings that exist in the `OrganizationRoles` enum. */
function isKnownRole(role: string): role is OrganizationRoles {
  return KNOWN_ROLES.has(role);
}

/** The top level of the feed: only `items` matters here. */
const FeedSchema = z.object({ items: z.array(z.unknown()) });

/** Read before full validation, so items not meant for the app are dropped silently. */
const InAppFlagSchema = z.object({
  _shelf: z.object({ inApp: z.literal(true) }),
});

/**
 * An absolute http(s) URL. `external_url` becomes a link's `href` and `image`
 * an `<img src>`, so any other scheme (`javascript:`, `data:`) is refused.
 */
const HttpUrlSchema = z.string().refine((value) => {
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}, "Expected an http(s) URL");

/** An in-app feed item. Unlisted fields (`content_html`, `summary`, ...) are ignored. */
const FeedItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  external_url: HttpUrlSchema.nullish(),
  image: HttpUrlSchema.nullish(),
  date_published: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), "Invalid date"),
  _shelf: z.object({
    inApp: z.literal(true),
    appRoles: z.array(z.string()).nullish(),
    markdown: z.string(),
  }),
});

/**
 * Validates a parsed JSON Feed and returns its in-app items as `FeedUpdate`s.
 *
 * - Items whose `_shelf.inApp` is not `true` are dropped.
 * - Malformed in-app items are skipped with a warning; the rest are kept.
 * - Unknown role strings in `_shelf.appRoles` are dropped. An empty list means
 *   every role; a list that held only unknown roles hides the item from
 *   everyone, so it is dropped here.
 *
 * Future-dated items are kept: `getFeedUpdates` filters them at read time.
 *
 * @param json - The parsed feed body
 * @returns The in-app items, in feed order
 * @throws {ShelfError} When the top level is not an object with an `items` array
 */
export function parseFeed(json: unknown): FeedUpdate[] {
  const feed = FeedSchema.safeParse(json);
  if (!feed.success) {
    throw new ShelfError({
      cause: feed.error,
      label: "Update",
      message: "The updates feed is not a JSON Feed with an items array.",
      shouldBeCaptured: false,
    });
  }

  const updates: FeedUpdate[] = [];
  /** Ids already taken: read state and React keys need each id once. */
  const seenIds = new Set<string>();

  feed.data.items.forEach((raw, index) => {
    if (!InAppFlagSchema.safeParse(raw).success) {
      return;
    }

    const item = FeedItemSchema.safeParse(raw);
    if (!item.success) {
      Logger.warn("Skipping a malformed item in the updates feed", {
        index,
        issues: item.error.issues.map((issue) => issue.path.join(".")),
      });
      return;
    }

    const { id, title, external_url, image, date_published, _shelf } =
      item.data;

    if (seenIds.has(id)) {
      Logger.warn("Skipping a repeated id in the updates feed", { id });
      return;
    }
    seenIds.add(id);

    const listedRoles = _shelf.appRoles ?? [];
    const targetRoles = listedRoles.filter(isKnownRole);

    /** A list of only unknown roles targets nobody, not everybody. */
    if (listedRoles.length > 0 && targetRoles.length === 0) {
      Logger.warn("Skipping an updates feed item with no known roles", {
        id,
        appRoles: listedRoles,
      });
      return;
    }

    updates.push({
      id,
      title,
      markdown: _shelf.markdown,
      url: external_url ?? null,
      imageUrl: image ?? null,
      publishDate: new Date(date_published),
      targetRoles,
    });
  });

  return updates;
}

/** The in-memory copy of the feed for this server process. */
type FeedCache = {
  /** Last good items, including future-dated ones. */
  items: FeedUpdate[];
  /** `ETag` of the response `items` came from, sent back as `If-None-Match`. */
  etag: string | null;
  /** Epoch ms after which the next call asks the website again. */
  nextFetchAt: number;
};

let cache: FeedCache | null = null;

/** The request in progress, shared by every caller that finds the copy stale. */
let inFlight: Promise<void> | null = null;

/** What one request to the feed produced. */
type FetchOutcome =
  | { kind: "fresh"; items: FeedUpdate[]; etag: string | null }
  | { kind: "not-modified" };

/**
 * Requests the feed once, abandoning it after `FEED_TIMEOUT_MS`.
 *
 * The timeout covers reading the body too, and the race against the abort
 * signal settles the call even when `fetch` ignores the signal.
 *
 * @param etag - The last `ETag`, sent as `If-None-Match` when present
 * @returns The parsed items, or `not-modified` on a 304
 * @throws When the request fails, times out, answers non-2xx or is not a feed
 */
async function requestFeed(etag: string | null): Promise<FetchOutcome> {
  const controller = new AbortController();
  const timedOut = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () =>
      reject(new Error(`Timed out after ${FEED_TIMEOUT_MS} ms`))
    );
  });
  // Stops an unhandled rejection when the request settles first and is then aborted.
  timedOut.catch(() => {});
  const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      Accept: "application/feed+json, application/json",
    };
    if (etag) {
      headers["If-None-Match"] = etag;
    }

    /** Read at call time so tests and self-hosters can change it without a reload. */
    const feedUrl = config.updates.feedUrl;

    const read = async (): Promise<FetchOutcome> => {
      const response = await fetch(feedUrl, {
        headers,
        signal: controller.signal,
      });

      if (response.status === 304) {
        return { kind: "not-modified" };
      }
      if (!response.ok) {
        throw new Error(`Feed answered ${response.status}`);
      }

      const body: unknown = JSON.parse(await response.text());
      return {
        kind: "fresh",
        items: parseFeed(body),
        etag: response.headers.get("ETag"),
      };
    };

    return await Promise.race([read(), timedOut]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/**
 * Refreshes the in-memory copy. Never throws: on failure it keeps the last
 * good copy (or an empty one) and schedules a retry after `FEED_RETRY_MS`.
 */
async function refreshFeed(): Promise<void> {
  try {
    const outcome = await requestFeed(cache?.etag ?? null);
    const nextFetchAt = Date.now() + FEED_FRESH_MS;

    if (outcome.kind === "not-modified") {
      cache = {
        items: cache?.items ?? [],
        etag: cache?.etag ?? null,
        nextFetchAt,
      };
      return;
    }

    cache = { items: outcome.items, etag: outcome.etag, nextFetchAt };
  } catch (cause) {
    Logger.warn("Could not refresh the updates feed; serving the last copy", {
      feedUrl: config.updates.feedUrl,
      reason: cause instanceof Error ? cause.message : String(cause),
      hasCopy: Boolean(cache && cache.items.length > 0),
    });
    cache = {
      items: cache?.items ?? [],
      etag: cache?.etag ?? null,
      nextFetchAt: Date.now() + FEED_RETRY_MS,
    };
  }
}

/**
 * Returns the website feed's in-app updates published up to now, refetching
 * when the copy is older than an hour.
 *
 * Never throws. When the website cannot be reached it returns the last good
 * copy, or `[]` if there never was one.
 *
 * @param options.waitForFirstFetch - When the process has no copy yet, wait
 *   for the first fetch (default). Pass `false` on hot paths such as the
 *   layout's sidebar count: they get `[]` straight away and the fetch fills
 *   the copy for the next request, so a slow website never delays every page.
 * @returns In-app feed items with `publishDate <= now`, in feed order
 */
export async function getFeedUpdates({
  waitForFirstFetch = true,
}: { waitForFirstFetch?: boolean } = {}): Promise<FeedUpdate[]> {
  if (!cache || Date.now() >= cache.nextFetchAt) {
    inFlight ??= refreshFeed().finally(() => {
      inFlight = null;
    });
    /**
     * Only a process with no copy yet waits for the website, and only when
     * the caller asks to. With a copy in hand, callers get it straight away
     * and the refresh lands for the next request.
     */
    if (!cache && waitForFirstFetch) {
      await inFlight;
    }
  }

  const now = Date.now();
  return (cache?.items ?? []).filter(
    (item) => item.publishDate.getTime() <= now
  );
}

/** Clears the in-memory copy and any in-flight request. For tests only. */
export function resetFeedCacheForTests(): void {
  cache = null;
  inFlight = null;
}
