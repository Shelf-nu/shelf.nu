import { Roles, AssetIndexMode, OrganizationRoles } from "@prisma/client";
import {
  PrismaClientKnownRequestError,
  type ITXClientDenyList,
} from "@prisma/client/runtime/library";

import { matchRequestUrl, http, HttpResponse } from "msw";
import { server } from "@mocks";
import {
  SUPABASE_URL,
  SUPABASE_AUTH_TOKEN_API,
  SUPABASE_AUTH_ADMIN_USER_API,
  authSession,
  authAccount,
} from "@mocks/handlers";
import {
  ORGANIZATION_ID,
  USER_EMAIL,
  USER_ID,
  USER_PASSWORD,
} from "@mocks/user";
import { db, type ExtendedPrismaClient } from "~/database/db.server";
import { captureServerEvent } from "~/integrations/posthog/client.server";

import { USER_WITH_SSO_DETAILS_SELECT } from "./fields";
import {
  createUser,
  createUserAccountForTesting,
  createUserOrAttachOrg,
  defaultUserCategories,
  findUserByEmail,
  findUserById,
} from "./service.server";
import { defaultColumnsForWorkspace } from "../asset-index-settings/helpers";
import { ensureAssetIndexModeForRole } from "../asset-index-settings/service.server";

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

// why: testing user account creation logic without executing actual database operations
vitest.mock("~/database/db.server", () => ({
  db: {
    $transaction: vitest.fn().mockImplementation((callback) => callback(db)),
    $queryRaw: vitest.fn().mockResolvedValue([]),
    user: {
      create: vitest.fn().mockResolvedValue({}),
      findFirst: vitest.fn().mockResolvedValue(null),
      findMany: vitest.fn().mockResolvedValue([]),
      findUnique: vitest.fn().mockResolvedValue(null),
    },
    organization: {
      findFirst: vitest.fn().mockResolvedValue({
        id: ORGANIZATION_ID,
      }),
    },
    userOrganization: {
      upsert: vitest.fn().mockResolvedValue({}),
    },
  },
}));

// why: the signup event is the sink under test for attribution; the real
// wrapper is a silent no-op without a PostHog key, so its calls are recorded
// here instead.
vitest.mock("~/integrations/posthog/client.server", () => ({
  captureServerEvent: vitest.fn(),
}));

// why: ensureAssetIndexModeForRole has its own db dependencies unrelated to user creation
vitest.mock("~/modules/asset-index-settings/service.server", () => ({
  ensureAssetIndexModeForRole: vitest.fn().mockResolvedValue(undefined),
}));

const username = `test-user-${USER_ID}`;

describe(createUserAccountForTesting.name, () => {
  it("should return null if no auth account created", async () => {
    expect.assertions(3);
    const fetchAuthAdminUserAPI = new Map();
    server.events.on("request:start", ({ request, requestId }) => {
      const matchesMethod = request.method === "POST";
      const matchesUrl = matchRequestUrl(
        new URL(request.url),
        SUPABASE_AUTH_ADMIN_USER_API,
        SUPABASE_URL
      ).matches;
      if (matchesMethod && matchesUrl)
        fetchAuthAdminUserAPI.set(requestId, request.clone());
    });
    // https://mswjs.io/docs/api/setup-server/use#one-time-override
    server.use(
      http.post(
        `${SUPABASE_URL}${SUPABASE_AUTH_ADMIN_USER_API}`,
        () =>
          HttpResponse.json(
            { message: "create-account-error", status: 400 },
            { status: 400 }
          ),
        { once: true }
      )
    );
    const result = await createUserAccountForTesting(
      USER_EMAIL,
      USER_PASSWORD,
      username
    );
    server.events.removeAllListeners();
    expect(result).toBeNull();
    expect(fetchAuthAdminUserAPI.size).toEqual(1);
    const [request] = fetchAuthAdminUserAPI.values();
    expect(await request.json()).toEqual({
      email: USER_EMAIL,
      password: USER_PASSWORD,
      email_confirm: true,
    });
  });
  it("should return null and delete auth account if unable to sign in", async () => {
    expect.assertions(5);
    const fetchAuthTokenAPI = new Map();
    const fetchAuthAdminUserAPI = new Map();
    server.events.on("request:start", ({ request, requestId }) => {
      const matchesMethod = request.method === "POST";
      const matchesUrl = matchRequestUrl(
        new URL(request.url),
        SUPABASE_AUTH_TOKEN_API,
        SUPABASE_URL
      ).matches;
      if (matchesMethod && matchesUrl)
        fetchAuthTokenAPI.set(requestId, request.clone());
    });
    server.events.on("request:start", ({ request, requestId }) => {
      const matchesMethod = request.method === "DELETE";
      const matchesUrl = matchRequestUrl(
        new URL(request.url),
        `${SUPABASE_AUTH_ADMIN_USER_API}/:userId`,
        SUPABASE_URL
      ).matches;
      if (matchesMethod && matchesUrl)
        fetchAuthAdminUserAPI.set(requestId, request.clone());
    });
    server.use(
      http.post(
        `${SUPABASE_URL}${SUPABASE_AUTH_TOKEN_API}`,
        () =>
          HttpResponse.json(
            { message: "sign-in-error", status: 400 },
            { status: 400 }
          ),
        { once: true }
      )
    );
    const result = await createUserAccountForTesting(
      USER_EMAIL,
      USER_PASSWORD,
      username
    );
    server.events.removeAllListeners();
    expect(result).toBeNull();
    expect(fetchAuthTokenAPI.size).toEqual(1);
    const [signInRequest] = fetchAuthTokenAPI.values();
    expect(await signInRequest.json()).toEqual({
      email: USER_EMAIL,
      password: USER_PASSWORD,
      gotrue_meta_security: {},
    });
    expect(fetchAuthAdminUserAPI.size).toEqual(1);
    // expect call delete auth account with the expected user id
    const [authAdminUserReq] = fetchAuthAdminUserAPI.values();
    expect(new URL(authAdminUserReq.url).pathname).toEqual(
      `${SUPABASE_AUTH_ADMIN_USER_API}/${USER_ID}`
    );
  });
  it("should return null and delete auth account if unable to create user in database", async () => {
    expect.assertions(4);
    const fetchAuthTokenAPI = new Map();
    const fetchAuthAdminUserAPI = new Map();
    server.events.on("request:start", ({ request, requestId }) => {
      const matchesMethod = request.method === "POST";
      const matchesUrl = matchRequestUrl(
        new URL(request.url),
        SUPABASE_AUTH_TOKEN_API,
        SUPABASE_URL
      ).matches;
      if (matchesMethod && matchesUrl)
        fetchAuthTokenAPI.set(requestId, request.clone());
    });
    server.events.on("request:start", ({ request, requestId }) => {
      const matchesMethod = request.method === "DELETE";
      const matchesUrl = matchRequestUrl(
        new URL(request.url),
        `${SUPABASE_AUTH_ADMIN_USER_API}/:userId`,
        SUPABASE_URL
      ).matches;
      if (matchesMethod && matchesUrl)
        fetchAuthAdminUserAPI.set(requestId, request.clone());
    });
    //@ts-expect-error missing vitest type
    db.user.create.mockResolvedValue(null);
    const result = await createUserAccountForTesting(
      USER_EMAIL,
      USER_PASSWORD,
      username
    );
    server.events.removeAllListeners();
    expect(result).toBeNull();
    expect(fetchAuthTokenAPI.size).toEqual(1);
    expect(fetchAuthAdminUserAPI.size).toEqual(1);
    // expect call delete auth account with the expected user id
    const [authAdminUserReq] = fetchAuthAdminUserAPI.values();
    expect(new URL(authAdminUserReq.url).pathname).toEqual(
      `${SUPABASE_AUTH_ADMIN_USER_API}/${USER_ID}`
    );
  });
  it("should create an account", async () => {
    expect.assertions(4);
    const fetchAuthAdminUserAPI = new Map();
    const fetchAuthTokenAPI = new Map();
    server.events.on("request:start", ({ request, requestId }) => {
      const matchesMethod = request.method === "POST";
      const matchesUrl = matchRequestUrl(
        new URL(request.url),
        SUPABASE_AUTH_ADMIN_USER_API,
        SUPABASE_URL
      ).matches;
      if (matchesMethod && matchesUrl)
        fetchAuthAdminUserAPI.set(requestId, request.clone());
    });
    server.events.on("request:start", ({ request, requestId }) => {
      const matchesMethod = request.method === "POST";
      const matchesUrl = matchRequestUrl(
        new URL(request.url),
        SUPABASE_AUTH_TOKEN_API,
        SUPABASE_URL
      ).matches;
      if (matchesMethod && matchesUrl)
        fetchAuthTokenAPI.set(requestId, request.clone());
    });

    //@ts-expect-error missing vitest type
    db.user.create.mockResolvedValue({
      id: USER_ID,
      email: USER_EMAIL,
      username: username,
      organizations: [
        {
          id: "org-id",
        },
      ],
    });
    // mock db transaction passing the db instance
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementationOnce((callback) => callback(db));
    const result = await createUserAccountForTesting(
      USER_EMAIL,
      USER_PASSWORD,
      username
    );

    // we don't want to test the implementation of the function
    result!.expiresAt = -1;
    server.events.removeAllListeners();

    expect(db.user.create).toBeCalledWith({
      data: {
        email: USER_EMAIL,
        id: USER_ID,
        username: username,
        firstName: undefined,
        lastName: undefined,
        createdWithInvite: undefined,
        // After the last changes because of SSO we dont need this anymore
        organizations: {
          create: [
            {
              name: "Personal",
              hasSequentialIdsMigrated: true, // New personal organizations don't need migration
              categories: {
                create: defaultUserCategories.map((c) => ({
                  ...c,
                  userId: USER_ID,
                })),
              },
              members: {
                create: {
                  name: "(Owner)",
                  user: { connect: { id: USER_ID } },
                },
              },
              assetIndexSettings: {
                create: {
                  mode: AssetIndexMode.ADVANCED,
                  // A brand-new personal workspace has no quantity-tracked assets.
                  columns: defaultColumnsForWorkspace({
                    hasQuantityAssets: false,
                  }),
                  user: {
                    connect: {
                      id: USER_ID,
                    },
                  },
                },
              },
            },
          ],
        },
        roles: {
          connect: {
            name: Roles["USER"],
          },
        },
      },
      select: {
        organizations: {
          select: { id: true },
        },
        ...USER_WITH_SSO_DETAILS_SELECT,
      },
    });
    expect(result).toEqual(authSession);
    expect(fetchAuthAdminUserAPI.size).toEqual(1);
    expect(fetchAuthTokenAPI.size).toEqual(1);
  });

  it("creates a personal workspace without PDF templates", async () => {
    //@ts-expect-error missing vitest type
    db.user.create.mockResolvedValue({
      id: USER_ID,
      email: USER_EMAIL,
      username,
      organizations: [{ id: "org-id" }],
    });
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementationOnce((callback) => callback(db));

    await createUserAccountForTesting(USER_EMAIL, USER_PASSWORD, username);

    const { data } = vi.mocked(db.user.create).mock.calls.at(-1)![0];
    const [personal] = (
      data.organizations as { create: Record<string, unknown>[] }
    ).create;
    expect(personal.name).toBe("Personal");
    expect(personal).not.toHaveProperty("pdfTemplates");
  });
});

const newUserMock = {
  id: USER_ID,
  email: USER_EMAIL,
  organizations: [{ id: ORGANIZATION_ID }],
};

/**
 * Tests for the invite acceptance flow in `createUserOrAttachOrg`.
 *
 * Covers the fallback logic that handles the "limbo" state: a user who signed
 * up but never confirmed their email has a Supabase auth account but no Prisma
 * User record. When they later accept a team invite, `createEmailAuthAccount`
 * fails (email exists), so we fall back to `confirmExistingAuthAccount` to
 * confirm the existing auth account and create the Prisma User.
 */
describe(createUserOrAttachOrg.name, () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // Default: no existing Prisma user, no existing auth user
    // @ts-expect-error missing vitest type
    db.user.findMany.mockResolvedValue([]);
    // @ts-expect-error missing vitest type
    db.$queryRaw.mockResolvedValue([]);
    // @ts-expect-error missing vitest type
    db.user.create.mockResolvedValue(newUserMock);
    // @ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback: any) => callback(db));
  });

  afterEach(() => {
    server.events.removeAllListeners();
  });

  /** Happy path: brand-new user with no prior Supabase account */
  it("creates a new user when no Prisma user and no Supabase account exists", async () => {
    const result = await createUserOrAttachOrg({
      email: USER_EMAIL,
      organizationId: ORGANIZATION_ID,
      roles: [OrganizationRoles.BASE],
      password: USER_PASSWORD,
      firstName: "Test",
      createdWithInvite: true,
    });

    expect(result.id).toBe(USER_ID);
    expect(db.user.create).toHaveBeenCalled();
  });

  /** The "limbo" bug: unconfirmed Supabase account exists, no Prisma User */
  it("falls back to confirming existing auth account when createEmailAuthAccount fails", async () => {
    // Override: createEmailAuthAccount fails (email already in Supabase)
    server.use(
      http.post(
        `${SUPABASE_URL}${SUPABASE_AUTH_ADMIN_USER_API}`,
        () =>
          HttpResponse.json(
            { message: "User already registered", status: 400 },
            { status: 400 }
          ),
        { once: true }
      ),
      // confirmExistingAuthAccount calls updateUserById (PUT)
      http.put(
        `${SUPABASE_URL}${SUPABASE_AUTH_ADMIN_USER_API}/:id`,
        () => HttpResponse.json(authAccount, { status: 200 }),
        { once: true }
      )
    );

    // confirmExistingAuthAccount queries auth.users to find existing account
    // @ts-expect-error missing vitest type
    db.$queryRaw.mockResolvedValueOnce([{ id: USER_ID }]);

    const result = await createUserOrAttachOrg({
      email: USER_EMAIL,
      organizationId: ORGANIZATION_ID,
      roles: [OrganizationRoles.BASE],
      password: USER_PASSWORD,
      firstName: "Test",
      createdWithInvite: true,
    });

    expect(result.id).toBe(USER_ID);
    expect(db.$queryRaw).toHaveBeenCalled();
    expect(db.user.create).toHaveBeenCalled();
  });

  /** No auth account can be created or found — user gets a clear error */
  it("throws when both createEmailAuthAccount and confirmExistingAuthAccount fail", async () => {
    // createEmailAuthAccount fails
    server.use(
      http.post(
        `${SUPABASE_URL}${SUPABASE_AUTH_ADMIN_USER_API}`,
        () =>
          HttpResponse.json(
            { message: "User already registered", status: 400 },
            { status: 400 }
          ),
        { once: true }
      )
    );

    // confirmExistingAuthAccount finds no auth user → returns null
    // @ts-expect-error missing vitest type
    db.$queryRaw.mockResolvedValueOnce([]);

    await expect(
      createUserOrAttachOrg({
        email: USER_EMAIL,
        organizationId: ORGANIZATION_ID,
        roles: [OrganizationRoles.BASE],
        password: USER_PASSWORD,
        firstName: "Test",
        createdWithInvite: true,
      })
    ).rejects.toThrow("We are facing some issue with your account");
  });

  /** Existing user accepting invite for a new org — no auth changes needed */
  it("attaches org to existing Prisma user without creating a new auth account", async () => {
    const existingUser = {
      id: USER_ID,
      email: USER_EMAIL,
      firstName: "Existing",
      lastName: "User",
      sso: false,
      userOrganizations: [],
    };

    // @ts-expect-error missing vitest type
    db.user.findMany.mockResolvedValueOnce([existingUser]);

    const result = await createUserOrAttachOrg({
      email: USER_EMAIL,
      organizationId: ORGANIZATION_ID,
      roles: [OrganizationRoles.BASE],
      password: USER_PASSWORD,
      firstName: "Existing",
      createdWithInvite: true,
    });

    expect(result.id).toBe(USER_ID);
    expect(db.userOrganization.upsert).toHaveBeenCalled();
    expect(db.user.create).not.toHaveBeenCalled();
  });

  /** The seeded index mode follows the invite's highest role, whatever its order */
  it.each([
    [[OrganizationRoles.SELF_SERVICE, OrganizationRoles.ADMIN]],
    [[OrganizationRoles.ADMIN, OrganizationRoles.SELF_SERVICE]],
  ])("seeds the index mode from the effective role of %j", async (roles) => {
    const existingUser = {
      id: USER_ID,
      email: USER_EMAIL,
      firstName: "Existing",
      lastName: "User",
      sso: false,
      userOrganizations: [],
    };

    // @ts-expect-error missing vitest type
    db.user.findMany.mockResolvedValueOnce([existingUser]);

    await createUserOrAttachOrg({
      email: USER_EMAIL,
      organizationId: ORGANIZATION_ID,
      roles,
      password: USER_PASSWORD,
      firstName: "Existing",
      createdWithInvite: true,
    });

    expect(ensureAssetIndexModeForRole).toHaveBeenCalledWith(
      expect.objectContaining({ role: OrganizationRoles.ADMIN })
    );
  });

  /** An address that differs only in letter case is the same person */
  it("attaches the existing account when the email differs only in letter case", async () => {
    const authAdminRequests: string[] = [];
    server.events.on("request:start", ({ request }) => {
      if (
        new URL(request.url).pathname.startsWith(SUPABASE_AUTH_ADMIN_USER_API)
      )
        authAdminRequests.push(request.method);
    });

    // @ts-expect-error missing vitest type
    db.user.findMany.mockResolvedValueOnce([
      {
        id: USER_ID,
        email: USER_EMAIL,
        firstName: "Existing",
        lastName: "User",
        sso: false,
        userOrganizations: [],
      },
    ]);

    const result = await createUserOrAttachOrg({
      email: "Hello@Supabase.com",
      organizationId: ORGANIZATION_ID,
      roles: [OrganizationRoles.BASE],
      password: USER_PASSWORD,
      firstName: "Existing",
      createdWithInvite: true,
    });

    expect(db.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { email: { in: [USER_EMAIL], mode: "insensitive" } },
      })
    );
    expect(result.id).toBe(USER_ID);
    expect(db.userOrganization.upsert).toHaveBeenCalled();
    // Attaching an existing account needs no auth admin call and no new row.
    expect(authAdminRequests).toEqual([]);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.user.create).not.toHaveBeenCalled();
  });

  /** Rows that differ only by case: the lowercase one is the account in use */
  it("prefers the lowercase row when several rows match the email", async () => {
    // @ts-expect-error missing vitest type
    db.user.findMany.mockResolvedValueOnce([
      {
        id: "stale-mixed-case-row",
        email: "Hello@Supabase.com",
        sso: false,
        userOrganizations: [],
      },
      {
        id: USER_ID,
        email: USER_EMAIL,
        sso: false,
        userOrganizations: [],
      },
    ]);

    const result = await createUserOrAttachOrg({
      email: USER_EMAIL,
      organizationId: ORGANIZATION_ID,
      roles: [OrganizationRoles.BASE],
      password: USER_PASSWORD,
      firstName: "Existing",
      createdWithInvite: true,
    });

    expect(result.id).toBe(USER_ID);
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.userOrganization.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId_organizationId: {
            userId: USER_ID,
            organizationId: ORGANIZATION_ID,
          },
        },
      })
    );
  });

  /**
   * Rows differing only by case with none in the stored lowercase form: the
   * account picked has to be the same on every call, so it is the oldest row.
   * That only holds while the query asks the database for that order.
   */
  it("asks for the oldest row first when no row carries the lowercase form", async () => {
    // @ts-expect-error missing vitest type
    db.user.findMany.mockResolvedValueOnce([
      {
        id: "oldest-mixed-case-row",
        email: "Hello@Supabase.com",
        sso: false,
        userOrganizations: [],
      },
      {
        id: "newer-mixed-case-row",
        email: "HELLO@SUPABASE.COM",
        sso: false,
        userOrganizations: [],
      },
    ]);

    const result = await createUserOrAttachOrg({
      email: USER_EMAIL,
      organizationId: ORGANIZATION_ID,
      roles: [OrganizationRoles.BASE],
      password: USER_PASSWORD,
      firstName: "Existing",
      createdWithInvite: true,
    });

    expect(db.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: "asc" } })
    );
    expect(result.id).toBe("oldest-mixed-case-row");
    expect(db.user.create).not.toHaveBeenCalled();
  });
});

/**
 * Tests for `createUser` idempotency on the primary key (SHELF-WEBAPP-1EA).
 *
 * When `user.create` hits a P2002 unique-constraint violation on `id`, a `User`
 * row already exists for this Supabase auth id (re-signup / partial signup).
 * Because the create + all side-effects run in one `$transaction`, the P2002
 * rolls everything back, so returning the pre-existing row is safe and does not
 * duplicate any side-effects.
 */
describe(createUser.name, () => {
  /** Prisma payload shape the transaction's create returns (subset used here). */
  const existingUser = {
    id: USER_ID,
    email: USER_EMAIL,
    organizations: [{ id: ORGANIZATION_ID }],
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    // @ts-expect-error missing vitest type
    db.user.create.mockResolvedValue(newUserMock);
    // why: the mocked $transaction just invokes the callback with the mocked db,
    // so the callback's `tx.user.create` resolves to whatever db.user.create does
    // @ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback: any) => callback(db));
  });

  it("persists detected format prefs onto the new user row", async () => {
    // why: DetectedFormatPrefs is the exact shape each entry action passes down
    const formatPrefs = {
      dateFormat: "DD_MM_YYYY",
      timeFormat: "H24",
      weekStart: "MONDAY",
      timeZone: "Europe/Amsterdam",
    } as const;

    await createUser({
      email: USER_EMAIL,
      userId: USER_ID,
      username,
      formatPrefs,
    });

    expect(db.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          dateFormat: "DD_MM_YYYY",
          timeFormat: "H24",
          weekStart: "MONDAY",
          timeZone: "Europe/Amsterdam",
        }),
      })
    );
  });

  it("gives the new user a Personal workspace they own, listing them as its owner", async () => {
    await createUser({
      email: USER_EMAIL,
      userId: USER_ID,
      username,
      firstName: "ZZ Ada",
      lastName: "Tester",
    });

    const { data } = vi.mocked(db.user.create).mock.calls[0][0];
    expect(data.organizations).toEqual({
      create: [
        {
          name: "Personal",
          hasSequentialIdsMigrated: true,
          categories: {
            create: defaultUserCategories.map((c) => ({
              ...c,
              userId: USER_ID,
            })),
          },
          members: {
            create: {
              name: "ZZ Ada Tester (Owner)",
              user: { connect: { id: USER_ID } },
            },
          },
          assetIndexSettings: {
            create: {
              mode: AssetIndexMode.ADVANCED,
              columns: defaultColumnsForWorkspace({ hasQuantityAssets: false }),
              user: { connect: { id: USER_ID } },
            },
          },
        },
      ],
    });
    expect(db.userOrganization.upsert).toHaveBeenCalledWith({
      where: {
        userId_organizationId: {
          userId: USER_ID,
          organizationId: ORGANIZATION_ID,
        },
      },
      create: {
        userId: USER_ID,
        organizationId: ORGANIZATION_ID,
        roles: [OrganizationRoles.OWNER],
      },
      update: { roles: { push: [OrganizationRoles.OWNER] } },
    });
  });

  it("omits the pref columns when no formatPrefs passed (resolver backfills at read)", async () => {
    await createUser({ email: USER_EMAIL, userId: USER_ID, username });

    // @ts-expect-error missing vitest type
    const createArg = db.user.create.mock.calls[0][0];
    expect(createArg.data.dateFormat).toBeUndefined();
    expect(createArg.data.timeZone).toBeUndefined();
  });

  it("returns the existing user when create throws a P2002 unique violation on id", async () => {
    // why: simulate Prisma raising a primary-key unique violation (id already
    // has a User row) so the create inside the transaction rejects with P2002
    const p2002 = new PrismaClientKnownRequestError(
      "Unique constraint failed on the fields: (`id`)",
      { code: "P2002", clientVersion: "test", meta: { target: ["id"] } }
    );
    // @ts-expect-error missing vitest type
    db.user.create.mockRejectedValueOnce(p2002);
    // @ts-expect-error missing vitest type
    db.user.findUnique.mockResolvedValueOnce(existingUser);

    const result = await createUser({
      email: USER_EMAIL,
      userId: USER_ID,
      username,
    });

    expect(result).toEqual(existingUser);
    // Looks the row up by id, not by any other field
    expect(db.user.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: expect.objectContaining({
        organizations: { select: { id: true } },
      }),
    });
    // No duplicate side-effects: nothing was re-created
    expect(db.userOrganization.upsert).not.toHaveBeenCalled();
  });

  it("reconciles the org association when an invite/SSO caller races a P2002 and the existing user is not yet a member", async () => {
    // why: the create + org association run in one rolled-back transaction, so a
    // concurrent P2002 race returns the existing user WITHOUT the requested org.
    // The recovery path must re-attach it (SHELF-WEBAPP-1EA follow-up).
    const NEW_ORG_ID = "org-the-user-is-not-in-yet";
    // Fresh object per test: the recovery path mutates `organizations` via push.
    const userMissingOrg = {
      id: USER_ID,
      email: USER_EMAIL,
      organizations: [] as { id: string }[],
    };
    const p2002 = new PrismaClientKnownRequestError(
      "Unique constraint failed on the fields: (`id`)",
      { code: "P2002", clientVersion: "test", meta: { target: ["id"] } }
    );
    // @ts-expect-error missing vitest type
    db.user.create.mockRejectedValueOnce(p2002);
    // @ts-expect-error missing vitest type
    db.user.findUnique.mockResolvedValueOnce(userMissingOrg);

    const result = await createUser({
      email: USER_EMAIL,
      userId: USER_ID,
      username,
      organizationId: NEW_ORG_ID,
      roles: [OrganizationRoles.ADMIN],
    });

    // Re-attaches the existing user to the requested org idempotently
    expect(db.userOrganization.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId_organizationId: {
            userId: USER_ID,
            organizationId: NEW_ORG_ID,
          },
        },
      })
    );
    // Still returns the pre-existing user, now carrying the reconciled org
    expect(result).toBe(userMissingOrg);
    expect(result.organizations).toContainEqual({ id: NEW_ORG_ID });
  });

  it("does NOT re-attach the org when the racing user is already a member", async () => {
    // why: re-attaching an existing membership would re-push roles via the
    // upsert's `push` update branch — the membership check must short-circuit.
    const userAlreadyMember = {
      id: USER_ID,
      email: USER_EMAIL,
      organizations: [{ id: ORGANIZATION_ID }],
    };
    const p2002 = new PrismaClientKnownRequestError(
      "Unique constraint failed on the fields: (`id`)",
      { code: "P2002", clientVersion: "test", meta: { target: ["id"] } }
    );
    // @ts-expect-error missing vitest type
    db.user.create.mockRejectedValueOnce(p2002);
    // @ts-expect-error missing vitest type
    db.user.findUnique.mockResolvedValueOnce(userAlreadyMember);

    const result = await createUser({
      email: USER_EMAIL,
      userId: USER_ID,
      username,
      organizationId: ORGANIZATION_ID,
      roles: [OrganizationRoles.ADMIN],
    });

    expect(result).toBe(userAlreadyMember);
    expect(db.userOrganization.upsert).not.toHaveBeenCalled();
  });

  it("throws when P2002 has no matching row for this id (conflict on another unique field)", async () => {
    // why: a P2002 on e.g. `email` with no row for this id is a genuine conflict
    const p2002 = new PrismaClientKnownRequestError(
      "Unique constraint failed on the fields: (`email`)",
      { code: "P2002", clientVersion: "test", meta: { target: ["email"] } }
    );
    // @ts-expect-error missing vitest type
    db.user.create.mockRejectedValueOnce(p2002);
    // @ts-expect-error missing vitest type
    db.user.findUnique.mockResolvedValueOnce(null);

    await expect(
      createUser({ email: USER_EMAIL, userId: USER_ID, username })
    ).rejects.toThrow("We had trouble while creating your account");
  });

  it("throws when create fails with a non-P2002 error", async () => {
    // why: a generic DB failure must still surface as a ShelfError, not silently
    // resolve — and must not attempt the idempotent lookup
    // @ts-expect-error missing vitest type
    db.user.create.mockRejectedValueOnce(new Error("connection reset"));

    await expect(
      createUser({ email: USER_EMAIL, userId: USER_ID, username })
    ).rejects.toThrow("We had trouble while creating your account");
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});

/**
 * The `signup_completed` event carries what the signup link asked for, so
 * PostHog funnels agree with the business-intel record.
 */
describe("createUser — signup attribution on the signup event", () => {
  /** The client shape a `$transaction` callback receives. */
  type TransactionClient = Omit<ExtendedPrismaClient, ITXClientDenyList>;

  beforeEach(() => {
    vitest.clearAllMocks();
    // @ts-expect-error missing vitest type
    db.user.create.mockResolvedValue(newUserMock);
    // why: the mocked $transaction just invokes the callback with the mocked db
    // @ts-expect-error missing vitest type
    db.$transaction.mockImplementation(
      (callback: (tx: TransactionClient) => Promise<unknown>) =>
        callback(db as unknown as TransactionClient)
    );
  });

  it("puts the plan, trial and campaign on the event and sets them once on the person", async () => {
    await createUser({
      email: USER_EMAIL,
      userId: USER_ID,
      username,
      signupIntent: {
        plan: "team",
        trial: true,
        utmSource: "website",
        utmMedium: "pricing",
        utmCampaign: "launch",
        utmContent: "hero",
      },
    });

    expect(captureServerEvent).toHaveBeenCalledWith({
      distinctId: USER_ID,
      event: "signup_completed",
      properties: {
        created_with_invite: false,
        is_sso: false,
        signup_plan: "team",
        signup_trial: true,
        utm_source: "website",
        utm_medium: "pricing",
        utm_campaign: "launch",
        utm_content: "hero",
      },
      setOnce: {
        initial_signup_plan: "team",
        initial_signup_trial: true,
        $initial_utm_source: "website",
        $initial_utm_medium: "pricing",
        $initial_utm_campaign: "launch",
        $initial_utm_content: "hero",
      },
    });
  });

  it("sends the event exactly as before when there is no intent", async () => {
    await createUser({ email: USER_EMAIL, userId: USER_ID, username });

    expect(captureServerEvent).toHaveBeenCalledWith({
      distinctId: USER_ID,
      event: "signup_completed",
      properties: { created_with_invite: false, is_sso: false },
      setOnce: undefined,
    });
  });
});

describe(findUserByEmail.name, () => {
  const findManyMock = db.user.findMany as unknown as ReturnType<
    typeof vitest.fn
  >;

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("finds an account stored with capitals from the address as typed", async () => {
    // why: the stored row keeps the capitals it was created with; sign-in
    // forms lowercase what the person types.
    findManyMock.mockResolvedValueOnce([
      { id: "user-1", email: "Karen.Smith@School.org" },
    ]);

    const user = await findUserByEmail("karen.smith@school.org");

    expect(user).toMatchObject({ id: "user-1" });
    expect(findManyMock).toHaveBeenCalledWith({
      where: {
        email: { in: ["karen.smith@school.org"], mode: "insensitive" },
      },
      orderBy: { createdAt: "asc" },
    });
  });

  it("prefers the row stored in lowercase when two differ only by case", async () => {
    // why: two rows can share an address up to case; the lowercase one is
    // what every path writes today, so it is the account to resolve to.
    findManyMock.mockResolvedValueOnce([
      { id: "older", email: "Karen.Smith@School.org" },
      { id: "lowercase", email: "karen.smith@school.org" },
    ]);

    expect(await findUserByEmail("Karen.Smith@School.org")).toMatchObject({
      id: "lowercase",
    });
  });

  it("falls back to the oldest account when none is stored in lowercase", async () => {
    // why: the query orders by creation, so the first row is the oldest.
    findManyMock.mockResolvedValueOnce([
      { id: "oldest", email: "KAREN@school.org" },
      { id: "newer", email: "Karen@School.org" },
    ]);

    expect(await findUserByEmail("karen@school.org")).toMatchObject({
      id: "oldest",
    });
  });

  it("returns null when no account has the address", async () => {
    findManyMock.mockResolvedValueOnce([]);

    expect(await findUserByEmail("nobody@school.org")).toBeNull();
  });
});

describe(findUserById.name, () => {
  const findUniqueMock = db.user.findUnique as unknown as ReturnType<
    typeof vitest.fn
  >;

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("reads only what sign-in needs, by id", async () => {
    // why: the row exists for this auth id.
    findUniqueMock.mockResolvedValueOnce({ id: "user-1", onboarded: true });

    expect(await findUserById("user-1")).toEqual({
      id: "user-1",
      onboarded: true,
    });
    expect(findUniqueMock).toHaveBeenCalledWith({
      where: { id: "user-1" },
      select: { id: true, onboarded: true },
    });
  });

  it("returns null instead of throwing when there is no account", async () => {
    // why: no row for this auth id yet.
    findUniqueMock.mockResolvedValueOnce(null);

    expect(await findUserById("user-new")).toBeNull();
  });
});
