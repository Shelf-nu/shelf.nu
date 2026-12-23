// @vitest-environment node

/**
 * The optional "Protect your account" step after onboarding: who is sent
 * straight on, and where `next` may point.
 *
 * @see {@link file://./../../../app/routes/_welcome+/secure-account.tsx}
 */
import type {
  LoaderFunctionArgs,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { hasVerifiedFactor } from "~/modules/auth/mfa/factors.server";
import { getUserByID } from "~/modules/user/service.server";
import { loader, shouldRevalidate } from "~/routes/_welcome+/secure-account";

// why: preventing Prisma from trying to connect to a real database in tests
vi.mock("~/database/db.server", () => ({ db: {} }));
// why: the user lookup reads the database.
vi.mock("~/modules/user/service.server", () => ({ getUserByID: vi.fn() }));
// why: the factor lookup calls the Supabase admin API.
vi.mock("~/modules/auth/mfa/factors.server", () => ({
  hasVerifiedFactor: vi.fn(),
}));

const context = { getSession: () => ({ userId: "user-123" }) };

/** Runs the loader for `/secure-account` with the given `next` value. */
function load(next?: string) {
  const url = new URL("http://localhost:3000/secure-account");
  if (next !== undefined) url.searchParams.set("next", next);
  return loader({
    request: new Request(url),
    context,
    params: {},
  } as unknown as LoaderFunctionArgs) as unknown as Promise<
    Response | { next: string }
  >;
}

describe("secure-account loader", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getUserByID).mockResolvedValue({ sso: false } as never);
    vi.mocked(hasVerifiedFactor).mockResolvedValue(false);
  });

  it("shows the page with a safe next for a user without a factor", async () => {
    const result = await load("/assets");
    expect(result).toMatchObject({ next: "/assets" });
  });

  it("resolves an off-site next to the home page", async () => {
    const result = await load("https://evil.example");
    expect(result).toMatchObject({ next: "/" });
  });

  it("sends a user who already has a factor on to next", async () => {
    vi.mocked(hasVerifiedFactor).mockResolvedValue(true);

    const response = (await load("/assets")) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/assets");
  });

  it("sends an SSO user on to next without a factor lookup", async () => {
    vi.mocked(getUserByID).mockResolvedValue({ sso: true } as never);

    const response = (await load("/assets")) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/assets");
    expect(hasVerifiedFactor).not.toHaveBeenCalled();
  });
});

describe("secure-account shouldRevalidate", () => {
  /** Builds the arguments React Router passes, with the given extras. */
  function args(
    extra: Partial<ShouldRevalidateFunctionArgs>
  ): ShouldRevalidateFunctionArgs {
    const url = new URL("http://localhost:3000/secure-account?next=/assets");
    return {
      currentUrl: url,
      currentParams: {},
      nextUrl: url,
      nextParams: {},
      defaultShouldRevalidate: true,
      ...extra,
    };
  }

  it("keeps the page after a form or fetcher submission so backup codes stay on screen", () => {
    expect(
      shouldRevalidate(
        args({ formMethod: "POST", actionStatus: 200, actionResult: {} })
      )
    ).toBe(false);
  });

  it("follows the default for a plain navigation", () => {
    expect(shouldRevalidate(args({ defaultShouldRevalidate: true }))).toBe(
      true
    );
    expect(shouldRevalidate(args({ defaultShouldRevalidate: false }))).toBe(
      false
    );
  });
});
