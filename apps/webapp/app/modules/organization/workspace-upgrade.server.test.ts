// @vitest-environment node
/**
 * Turning a Personal workspace into the Team workspace, over a recording
 * client backed by a small in-memory table of workspaces.
 *
 * The fake applies the type flip's `where` to that table, so a repeated or
 * raced conversion meets the same compare-and-set the database would. It does
 * not undo writes on rollback: the tests read the call log for what a
 * rolled-back transaction attempted.
 *
 * @see {@link file://./workspace-upgrade.server.ts}
 */
import { AssetIndexMode, OrganizationType } from "@prisma/client";
import type { DbCall } from "@helpers/recording-db";
import { transactionCommitAfter, writesIn } from "@helpers/recording-db";
import type * as TierService from "~/modules/tier/service.server";
import { getUserTierLimit } from "~/modules/tier/service.server";
import { upgradePersonalWorkspaceToTeam } from "./workspace-upgrade.server";
import { defaultColumnsForWorkspace } from "../asset-index-settings/helpers";
import { defaultUserCategories } from "../category/default-categories";

const USER = "user-1";

/** One row of the fake `Organization` table. */
type FakeWorkspace = {
  id: string;
  userId: string;
  type: OrganizationType;
  name: string;
  currency: string;
  assetCount: number;
};

const fake = vi.hoisted(() => ({
  log: [] as DbCall[],
  read: (model: string, method: string, args: unknown): unknown =>
    readFor(model, method, args),
  write: (model: string, method: string, args: unknown): unknown =>
    writeFor(model, method, args),
  workspaces: [] as FakeWorkspace[],
  /**
   * Runs just before the type flip is applied, to stand in for a request that
   * commits between this one's plan and its flip.
   */
  beforeFlip: null as (() => void) | null,
}));

// why: the database is the boundary under the service. Every call is recorded
// in order, and the workspace table answers the reads and the type flip.
vi.mock("~/database/db.server", async () => {
  const { createRecordingDb } = await import("@helpers/recording-db");
  return { db: createRecordingDb(fake) };
});

// why: the tier lookup reads the user's plan row; the plan's workspace limit
// is the input these tests vary. The limit rule itself stays the real one.
vi.mock("~/modules/tier/service.server", async (importOriginal) => ({
  ...(await importOriginal<typeof TierService>()),
  getUserTierLimit: vi.fn(),
}));

/** Answers the reads the service makes from the fake workspace table. */
function readFor(model: string, method: string, args: unknown): unknown {
  const where = (args as { where?: Record<string, unknown> }).where ?? {};
  if (model === "organization" && method === "findMany") {
    return fake.workspaces
      .filter((workspace) => workspace.userId === where.userId)
      .map((workspace) => ({
        id: workspace.id,
        type: workspace.type,
        _count: { assets: workspace.assetCount },
      }));
  }
  if (model === "organization" && method === "findUniqueOrThrow") {
    const { assetCount: _assetCount, ...row } =
      fake.workspaces.find((workspace) => workspace.id === where.id) ?? {};
    return row;
  }
  if (model === "user" && method === "findUniqueOrThrow") {
    return { firstName: "ZZ Ada", lastName: "Tester", displayName: null };
  }
  return null;
}

/** Applies the service's writes to the fake workspace table. */
function writeFor(model: string, method: string, args: unknown): unknown {
  if (model === "organization" && method === "updateMany") {
    fake.beforeFlip?.();
    const { where, data } = args as {
      where: Partial<Pick<FakeWorkspace, "id" | "userId" | "type">>;
      data: Pick<FakeWorkspace, "type" | "name" | "currency">;
    };
    // Every column the `where` names must match; a column it leaves out
    // matches any row, as in SQL.
    const matched = fake.workspaces.filter((workspace) =>
      Object.entries(where).every(
        ([column, value]) => workspace[column as keyof typeof where] === value
      )
    );
    matched.forEach((workspace) => Object.assign(workspace, data));
    return { count: matched.length };
  }
  if (model === "organization" && method === "create") {
    const { data } = args as {
      data: { name: string; type?: OrganizationType };
    };
    const id = `org-fresh-${fake.workspaces.length}`;
    fake.workspaces.push({
      id,
      userId: USER,
      // The schema default, as Postgres applies it.
      type: data.type ?? OrganizationType.PERSONAL,
      name: data.name,
      currency: "USD",
      assetCount: 0,
    });
    return { id };
  }
  if (model === "organization" && method === "update") {
    return { id: (args as { where: { id: string } }).where.id };
  }
  return {};
}

/** A workspace the test user owns. */
function owned(
  id: string,
  type: OrganizationType,
  assetCount: number
): FakeWorkspace {
  return {
    id,
    userId: USER,
    type,
    name: "Personal",
    currency: "USD",
    assetCount,
  };
}

/** The Team plan's limit: the Personal workspace plus one Team workspace. */
function onTeamPlan(maxOrganizations = 2) {
  vi.mocked(getUserTierLimit).mockResolvedValue({
    id: "tier_2",
    maxOrganizations,
  } as Awaited<ReturnType<typeof getUserTierLimit>>);
}

const convert = (image: File | null = null) =>
  upgradePersonalWorkspaceToTeam({
    userId: USER,
    name: "ZZ Test Team",
    currency: "EUR",
    image,
  });

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

beforeEach(() => {
  vi.clearAllMocks();
  fake.log.length = 0;
  fake.beforeFlip = null;
  fake.workspaces = [owned("org-personal", OrganizationType.PERSONAL, 12)];
  onTeamPlan();
});

describe("upgradePersonalWorkspaceToTeam", () => {
  it("turns the Personal workspace into the Team workspace, keeping its id", async () => {
    const converted = await convert();

    expect(converted).toEqual({
      id: "org-personal",
      userId: USER,
      type: OrganizationType.TEAM,
      name: "ZZ Test Team",
      currency: "EUR",
    });
    expect(fake.workspaces).toEqual([
      {
        id: "org-personal",
        userId: USER,
        type: OrganizationType.TEAM,
        name: "ZZ Test Team",
        currency: "EUR",
        assetCount: 12,
      },
      {
        id: "org-fresh-1",
        userId: USER,
        type: OrganizationType.PERSONAL,
        name: "Personal",
        currency: "USD",
        assetCount: 0,
      },
    ]);
  });

  it("flips the type only while the workspace is still the user's Personal workspace", async () => {
    await convert();

    const flip = fake.log.find(
      (call) => call.model === "organization" && call.method === "updateMany"
    );
    expect(flip?.args).toEqual({
      where: {
        id: "org-personal",
        userId: USER,
        type: OrganizationType.PERSONAL,
      },
      data: {
        type: OrganizationType.TEAM,
        name: "ZZ Test Team",
        currency: "EUR",
      },
    });
  });

  it("gives the user a fresh Personal workspace shaped like the one signup creates", async () => {
    await convert();

    const create = fake.log.find(
      (call) => call.model === "organization" && call.method === "create"
    );
    expect(create?.args).toEqual({
      data: {
        name: "Personal",
        hasSequentialIdsMigrated: true,
        categories: {
          create: defaultUserCategories.map((c) => ({ ...c, userId: USER })),
        },
        members: {
          create: {
            name: "ZZ Ada Tester (Owner)",
            user: { connect: { id: USER } },
          },
        },
        assetIndexSettings: {
          create: {
            mode: AssetIndexMode.ADVANCED,
            columns: defaultColumnsForWorkspace({ hasQuantityAssets: false }),
            user: { connect: { id: USER } },
          },
        },
        owner: { connect: { id: USER } },
        userOrganizations: { create: { userId: USER, roles: ["OWNER"] } },
      },
      select: { id: true },
    });
  });

  it("writes only workspace rows, all in one committed transaction", async () => {
    await convert();

    const writes = writesIn(fake.log);
    expect(writes.map((call) => `${call.model}.${call.method}`)).toEqual([
      "organization.updateMany",
      "organization.create",
    ]);
    const commits = writes.map((call) =>
      transactionCommitAfter(fake.log, fake.log.indexOf(call))
    );
    expect(new Set(commits).size).toBe(1);
    expect(commits[0]).toBeGreaterThan(fake.log.indexOf(writes[1]));
  });

  it.each([
    {
      plan: "the Team plan, now at its limit",
      maxOrganizations: 2,
      status: 403,
      message: "You cannot create more workspaces with your current plan.",
    },
    {
      plan: "a plan with room for more workspaces",
      maxOrganizations: 5,
      status: 400,
      message:
        "Your Personal workspace has no assets to keep. If you just converted it, your Team workspace is already in your workspace list. Otherwise start with an empty Team workspace.",
    },
  ])(
    "refuses a second conversion on $plan and writes nothing",
    async ({ maxOrganizations, status, message }) => {
      onTeamPlan(maxOrganizations);
      await convert();
      const afterFirst = fake.log.length;

      await expect(convert()).rejects.toMatchObject({
        status,
        message,
        shouldBeCaptured: false,
      });
      expect(writesIn(fake.log.slice(afterFirst))).toEqual([]);
      expect(
        fake.workspaces.map((workspace) => [workspace.id, workspace.type])
      ).toEqual([
        ["org-personal", OrganizationType.TEAM],
        ["org-fresh-1", OrganizationType.PERSONAL],
      ]);
    }
  );

  it("aborts without creating anything when another request converted the workspace first", async () => {
    fake.beforeFlip = () => {
      fake.workspaces[0].type = OrganizationType.TEAM;
    };

    await expect(convert()).rejects.toMatchObject({
      status: 409,
      shouldBeCaptured: false,
    });

    const flipAt = fake.log.findIndex(
      (call) => call.model === "organization" && call.method === "updateMany"
    );
    expect(transactionCommitAfter(fake.log, flipAt)).toBe(-1);
    expect(
      fake.log.some(
        (call) => call.model === "organization" && call.method === "create"
      )
    ).toBe(false);
  });

  it.each([
    {
      name: "a user who owns no Personal workspace",
      workspaces: [],
      status: 400,
    },
    {
      name: "a user who owns two Personal workspaces",
      workspaces: [
        owned("org-a", OrganizationType.PERSONAL, 3),
        owned("org-b", OrganizationType.PERSONAL, 4),
      ],
      status: 400,
    },
    {
      name: "a user who already owns a Team workspace at the Team plan's limit",
      workspaces: [
        owned("org-personal", OrganizationType.PERSONAL, 12),
        owned("org-team", OrganizationType.TEAM, 30),
      ],
      status: 403,
    },
    {
      name: "a user whose Personal workspace is empty",
      workspaces: [owned("org-personal", OrganizationType.PERSONAL, 0)],
      status: 400,
    },
  ])("refuses $name without writing", async ({ workspaces, status }) => {
    fake.workspaces = workspaces;

    await expect(convert()).rejects.toMatchObject({
      status,
      shouldBeCaptured: false,
    });
    expect(writesIn(fake.log)).toEqual([]);
  });

  it("converts beside an existing Team workspace when the plan has room", async () => {
    onTeamPlan(3);
    fake.workspaces = [
      owned("org-team", OrganizationType.TEAM, 30),
      owned("org-personal", OrganizationType.PERSONAL, 12),
    ];

    const converted = await convert();

    expect(converted.id).toBe("org-personal");
    expect(converted.type).toBe(OrganizationType.TEAM);
  });

  it("refuses a logo that is not an image before writing anything", async () => {
    const notAnImage = new File(["<script>alert(1)</script>"], "logo.png", {
      type: "image/png",
    });

    await expect(convert(notAnImage)).rejects.toMatchObject({
      status: 400,
      shouldBeCaptured: false,
    });
    expect(writesIn(fake.log)).toEqual([]);
  });

  it("puts a valid logo on the converted workspace in the same transaction", async () => {
    await convert(new File([PNG_BYTES], "logo.png", { type: "image/png" }));

    const logoWrite = fake.log.find(
      (call) => call.model === "organization" && call.method === "update"
    );
    const imageData = {
      blob: PNG_BYTES,
      contentType: "image/png",
      ownerOrg: { connect: { id: "org-personal" } },
      user: { connect: { id: USER } },
    };
    expect(logoWrite?.args).toEqual({
      where: { id: "org-personal" },
      data: { image: { upsert: { create: imageData, update: imageData } } },
      select: { id: true },
    });
    const flipAt = fake.log.findIndex((call) => call.method === "updateMany");
    expect(transactionCommitAfter(fake.log, fake.log.indexOf(logoWrite!))).toBe(
      transactionCommitAfter(fake.log, flipAt)
    );
  });
});
