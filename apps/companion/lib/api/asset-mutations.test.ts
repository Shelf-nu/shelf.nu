/**
 * Contract tests for the out-of-service and archive calls in the asset mutation API: the
 * request each one sends (path, method, body, retry) and the response it hands
 * back, with fixtures in the shape the mobile routes answer.
 *
 * The producer side is pinned in
 * `apps/webapp/test/routes-tests/api+/mobile+/asset.out-of-service.test.ts`
 * and `asset.back-in-service.test.ts`, and for archiving in
 * `apps/webapp/test/routes-tests/api+/mobile.asset.archive.test.ts`.
 *
 * These run under Node's test runner via tsx, so this file must not import
 * React Native, Expo, or `@/`-aliased paths; the transport is replaced below.
 *
 * @see ./asset-mutations.ts
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { before, beforeEach, describe, it, mock } from "node:test";

/** One request the fake transport received. */
type SentRequest = { path: string; init: RequestInit & { retry?: boolean } };

const sent: SentRequest[] = [];
/** What the fake transport answers the next request with. */
let nextAnswer: unknown = { data: null, error: null };

// why: the real transport reads the session, the active server and native
// modules; these tests are about what the calls send and hand back.
mock.module(pathToFileURL(join(__dirname, "client.ts")).href, {
  namedExports: {
    apiFetch: async (path: string, init: SentRequest["init"] = {}) => {
      sent.push({ path, init });
      return nextAnswer;
    },
    apiUpload: async () => ({ data: null, error: null }),
  },
});

// why: the response cache binds to the real transport's account counter; the
// out-of-service calls never read through it.
mock.module(pathToFileURL(join(__dirname, "cache.ts")).href, {
  namedExports: {
    cachedApiFetch: async () => ({ data: null, error: null }),
    invalidateResponseCache: () => {},
  },
});

let assetMutationsApi: typeof import("./asset-mutations").assetMutationsApi;

before(async () => {
  ({ assetMutationsApi } = await import("./asset-mutations"));
});

beforeEach(() => {
  sent.length = 0;
  nextAnswer = { data: null, error: null };
});

/** Splits a sent path into its pathname and query. */
function parse(path: string) {
  const url = new URL(path, "https://shelf.test");
  return {
    pathname: url.pathname,
    query: Object.fromEntries(url.searchParams),
  };
}

describe("take out of service", () => {
  it("posts the trimmed reason and the bare date, once", async () => {
    await assetMutationsApi.takeOutOfService("org-1", {
      assetId: "asset-1",
      reason: "  Cracked   propeller ",
      until: "2026-12-15",
    });

    assert.equal(sent.length, 1);
    assert.deepEqual(parse(sent[0].path), {
      pathname: "/api/mobile/asset/out-of-service",
      query: { orgId: "org-1" },
    });
    assert.equal(sent[0].init.method, "POST");
    assert.equal(sent[0].init.retry, false);
    assert.deepEqual(JSON.parse(String(sent[0].init.body)), {
      assetId: "asset-1",
      reason: "Cracked propeller",
      until: "2026-12-15",
    });
  });

  it("sends null for no expected-back date", async () => {
    await assetMutationsApi.takeOutOfService("org-1", {
      assetId: "asset-1",
      reason: "Broken",
      until: null,
    });
    assert.equal(JSON.parse(String(sent[0].init.body)).until, null);
  });

  it("hands back the server's answer as it came", async () => {
    // The answer `asset.out-of-service.ts` sends on success.
    const answer = {
      data: {
        asset: {
          id: "asset-1",
          outOfServiceAt: "2026-12-01T10:00:00.000Z",
          outOfServiceReason: "Cracked propeller",
          outOfServiceUntil: "2026-12-15",
        },
        modelReservationsShort: 1,
      },
      error: null,
    };
    nextAnswer = answer;
    assert.deepEqual(
      await assetMutationsApi.takeOutOfService("org-1", {
        assetId: "asset-1",
        reason: "Cracked propeller",
        until: "2026-12-15",
      }),
      answer
    );
  });

  it("hands back a refusal's sentence, 409 included", async () => {
    const refusal = {
      data: null,
      error: '"Drone" is already out of service.',
      status: 409,
    };
    nextAnswer = refusal;
    assert.deepEqual(
      await assetMutationsApi.takeOutOfService("org-1", {
        assetId: "asset-1",
        reason: "Broken",
        until: null,
      }),
      refusal
    );
  });
});

describe("bookings holding the asset", () => {
  it("reads the count with the asset in the query", async () => {
    nextAnswer = { data: { activeBookingCount: 2 }, error: null };
    const result = await assetMutationsApi.outOfServiceImpact(
      "org-1",
      "asset-1"
    );

    assert.deepEqual(parse(sent[0].path), {
      pathname: "/api/mobile/asset/out-of-service",
      query: { orgId: "org-1", assetId: "asset-1" },
    });
    assert.equal(sent[0].init.method, undefined);
    assert.deepEqual(result, { data: { activeBookingCount: 2 }, error: null });
  });

  it("keeps an id with reserved characters inside its query value", async () => {
    await assetMutationsApi.outOfServiceImpact("org-1", "a&orgId=other");
    assert.deepEqual(parse(sent[0].path).query, {
      orgId: "org-1",
      assetId: "a&orgId=other",
    });
  });
});

describe("put back in service", () => {
  it("posts the asset id, once", async () => {
    nextAnswer = {
      data: { asset: { id: "asset-1", outOfServiceAt: null } },
      error: null,
    };
    const result = await assetMutationsApi.putBackInService("org-1", "asset-1");

    assert.deepEqual(parse(sent[0].path), {
      pathname: "/api/mobile/asset/back-in-service",
      query: { orgId: "org-1" },
    });
    assert.equal(sent[0].init.method, "POST");
    assert.equal(sent[0].init.retry, false);
    assert.deepEqual(JSON.parse(String(sent[0].init.body)), {
      assetId: "asset-1",
    });
    assert.deepEqual(result, {
      data: { asset: { id: "asset-1", outOfServiceAt: null } },
      error: null,
    });
  });
});

describe("archive", () => {
  for (const confirmModelShortfall of [false, true]) {
    it(`posts the asset id with confirmModelShortfall ${confirmModelShortfall}, once`, async () => {
      // The answer `asset.archive.ts` sends on success.
      const answer = {
        data: {
          asset: { id: "asset-1", archivedAt: "2026-12-01T10:00:00.000Z" },
          draftBookingCount: 1,
          message: "The asset is hidden from your lists.",
        },
        error: null,
      };
      nextAnswer = answer;

      const result = await assetMutationsApi.archiveAsset("org-1", "asset-1", {
        confirmModelShortfall,
      });

      assert.equal(sent.length, 1);
      assert.deepEqual(parse(sent[0].path), {
        pathname: "/api/mobile/asset/archive",
        query: { orgId: "org-1" },
      });
      assert.equal(sent[0].init.method, "POST");
      assert.equal(sent[0].init.retry, false);
      assert.deepEqual(JSON.parse(String(sent[0].init.body)), {
        assetId: "asset-1",
        confirmModelShortfall,
      });
      assert.deepEqual(result, answer);
    });
  }
});
