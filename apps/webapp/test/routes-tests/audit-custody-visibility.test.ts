// @vitest-environment node
/**
 * Whose custody the audit loaders send, by the viewer's custody reach.
 *
 * Every loader that returns an audit's assets returns who holds them too: the
 * web audit layout, overview, activity and scan loaders, and the mobile audit
 * endpoint. A member who sees only their own custody gets their own name and
 * nothing that identifies another holder; everyone else gets every holder.
 *
 * The audit here covers a colleague's custody, so its stored scope names them
 * too. The audits list and the receipt PDF send the audit row without its
 * assets' holders, and are held to the same rule for that scope.
 *
 * The real audit service runs here against a fake database that returns only
 * the columns each query selects, so a field the redaction depends on cannot
 * be dropped from a query unnoticed.
 *
 * @see {@link file://./../../app/utils/custody-visibility.server.ts}
 * @see {@link file://./../../app/modules/audit/service.server.ts}
 * @see {@link file://./../../app/modules/audit/quantity.ts} withoutScopeCustodian
 */
import type { OrganizationRoles } from "@prisma/client";
import { mobileUserContext } from "@helpers/mobile-user-context";
import type { RecordingDbState } from "@helpers/recording-db";
import { permissionContext } from "@helpers/role-access";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { dbState, requirePermission, getMobileUserContext } = vi.hoisted(() => ({
  dbState: { log: [], read: () => null } as RecordingDbState,
  requirePermission: vi.fn(),
  getMobileUserContext: vi.fn(),
}));

// why: keeps the loaders off a real database; reads answer from AUDIT below.
vi.mock("~/database/db.server", async () => {
  const { createRecordingDb } = await import("@helpers/recording-db");
  return { db: createRecordingDb(dbState) };
});

// why: the web permission gate reads the session; each test supplies the role.
vi.mock("~/utils/roles.server", () => ({ requirePermission }));

// why: mobile token auth needs Supabase; each test supplies the role.
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn(() => Promise.resolve({ user: { id: VIEWER.id } })),
  requireOrganizationAccess: vi.fn(() => Promise.resolve("org-1")),
  requireMobilePermission: vi.fn(() => Promise.resolve()),
  getMobileUserContext,
}));

// why: importing the scheduler connects pg-boss to a database.
vi.mock("~/utils/scheduler.server", () => ({
  scheduler: {},
  QueueNames: {},
}));

// why: the overview's findings are other reads, with their own suite.
vi.mock("~/modules/audit/findings.server", () => ({
  getAuditFindingsPage: vi.fn(() => Promise.resolve({ findings: [] })),
  getAuditWideFindings: vi.fn(() => Promise.resolve({ notes: [], images: [] })),
}));

// why: PostHog is an external service, told when the receipt is previewed.
vi.mock("~/integrations/posthog/client.server", () => ({
  captureServerEvent: vi.fn(),
}));

import { loader as layoutLoader } from "~/routes/_layout+/audits.$auditId";
import { loader as activityLoader } from "~/routes/_layout+/audits.$auditId.activity";
import { loader as overviewLoader } from "~/routes/_layout+/audits.$auditId.overview";
import { loader as scanLoader } from "~/routes/_layout+/audits.$auditId.scan";
import { loader as listLoader } from "~/routes/_layout+/audits._index";
import { loader as pdfLoader } from "~/routes/api+/audits.$auditId.generate-pdf";
import { loader as mobileLoader } from "~/routes/api+/mobile+/audits.$auditId";

type Row = Record<string, unknown>;
type Query = { select?: Row; include?: Row };

/** A person with an account, as the `User` columns the audit queries read. */
function person(id: string, firstName: string, lastName: string) {
  return {
    id,
    firstName,
    lastName,
    displayName: `${firstName} ${lastName}`,
    email: `${firstName.toLowerCase()}@example.com`,
    profilePicture: `https://example.com/${firstName.toLowerCase()}.png`,
  };
}

const CREATOR = person("user-creator", "Casey", "Creator");
const VIEWER = person("user-viewer", "Vera", "Viewer");
const COLLEAGUE = person("user-colleague", "Olaf", "Colleague");

/** A team member who holds an asset, with or without an account. */
type Holder = { id: string; name: string; user: typeof VIEWER | null };

const VIEWER_MEMBER: Holder = {
  id: "member-viewer",
  name: VIEWER.displayName,
  user: VIEWER,
};
const COLLEAGUE_MEMBER: Holder = {
  id: "member-colleague",
  name: COLLEAGUE.displayName,
  user: COLLEAGUE,
};
const CONTRACTOR_MEMBER: Holder = {
  id: "member-contractor",
  name: "Nora Contractor",
  user: null,
};

/** One audited asset and its holders, in the order the database returns them. */
function auditedAsset(id: string, ...heldBy: Holder[]) {
  return {
    id: `audit-${id}`,
    assetId: id,
    auditSessionId: "audit-1",
    expected: true,
    status: "PENDING",
    expectedQuantity: null,
    foundQuantity: null,
    _count: { notes: 0, images: 0 },
    asset: {
      id,
      title: id,
      mainImage: null,
      thumbnailImage: null,
      mainImageExpiration: null,
      assetModel: null,
      category: null,
      tags: [],
      qrCodes: [],
      barcodes: [],
      assetLocations: [],
      archivedAt: null,
      outOfServiceAt: null,
      custody: heldBy.map((holder) => ({
        custodian: { ...holder, userId: holder.user?.id ?? null },
      })),
    },
  };
}

/**
 * An audit of the colleague's custody, assigned to the viewer: one asset the
 * viewer holds, two they do not, and a pool they share with the colleague.
 */
const AUDIT = {
  id: "audit-1",
  organizationId: "org-1",
  name: "ZZ Test audit",
  status: "ACTIVE",
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  createdById: CREATOR.id,
  createdBy: CREATOR,
  completedAt: null,
  scopeMeta: { custodianUserId: COLLEAGUE.id },
  expectedAssetCount: 4,
  foundAssetCount: 0,
  missingAssetCount: 4,
  unexpectedAssetCount: 0,
  assignments: [{ id: "assignment-1", userId: VIEWER.id, user: VIEWER }],
  assets: [
    auditedAsset("held-by-viewer", VIEWER_MEMBER),
    auditedAsset("held-by-colleague", COLLEAGUE_MEMBER),
    auditedAsset("held-by-contractor", CONTRACTOR_MEMBER),
    auditedAsset("shared-pool", COLLEAGUE_MEMBER, VIEWER_MEMBER),
  ],
};

/** The workspace row the receipt prints from. */
const ORGANIZATION = {
  id: "org-1",
  name: "ZZ Test workspace",
  qrIdDisplayPreference: "QR_ID",
  barcodesEnabled: false,
  showQrCodesOnPdfs: false,
};

/** Everything that identifies a holder other than the viewer. */
const OTHER_HOLDERS = [
  COLLEAGUE.id,
  COLLEAGUE.firstName,
  COLLEAGUE.lastName,
  COLLEAGUE.email,
  COLLEAGUE.profilePicture,
  COLLEAGUE_MEMBER.id,
  CONTRACTOR_MEMBER.name,
  CONTRACTOR_MEMBER.id,
];

/** Columns that hold an object, which a whole-row read returns like any other. */
const JSON_COLUMNS = ["scopeMeta"];

const isRelation = (field: string, value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  !(value instanceof Date) &&
  !JSON_COLUMNS.includes(field);

/**
 * The part of `row` a Prisma query returns: the selected fields, or with
 * `include` (or neither) every column plus the included relations.
 */
function project(row: Row, { select, include }: Query): Row {
  const columns = select
    ? []
    : Object.entries(row).filter(([field, value]) => !isRelation(field, value));
  const asked = Object.entries(select ?? include ?? {})
    .filter(([field, wanted]) => wanted && field in row)
    .map(([field, wanted]) => {
      const value = row[field];
      if (!isRelation(field, value) || wanted === true) return [field, value];
      const nested = wanted as Query;
      return [
        field,
        Array.isArray(value)
          ? value.map((item: Row) => project(item, nested))
          : project(value as Row, nested),
      ];
    });
  return Object.fromEntries([...columns, ...asked]) as Row;
}

/** Answers the loaders' reads from the rows above; any other model is empty. */
function readAudit(model: string, method: string, args: unknown) {
  if (method === "count") return 0;
  if (method === "groupBy") return [];
  const query = (args ?? {}) as Query;
  if (model === "auditSession") {
    const audit = project(AUDIT, query);
    return method === "findMany" ? [audit] : audit;
  }
  if (model === "organization") return project(ORGANIZATION, query);
  if (method !== "findMany") return null;
  if (model === "auditAsset") {
    return AUDIT.assets.map((row) => project(row, query));
  }
  if (model === "asset") {
    return AUDIT.assets.map((row) => project(row.asset, query));
  }
  return [];
}

/** The payload fields these tests read. Each loader sends some of them. */
type AuditBody = {
  session: { assets: { asset: AssetWithHolder }[] };
  items: AssetWithHolder[];
  expectedAssets: { id: string; custodianName: string | null }[];
};
type AssetWithHolder = {
  id: string;
  custody: { custodian: { name: string } }[];
};

/** Runs a loader as the viewer and returns its body; a refusal throws. */
async function load(
  loader: (args: never) => Promise<unknown>,
  path: string
): Promise<AuditBody> {
  const response = await loader({
    context: { getSession: () => ({ userId: VIEWER.id }) },
    request: new Request(`http://localhost${path}`),
    params: { auditId: "audit-1" },
  } as never);
  return (response as { data: AuditBody }).data;
}

const LOADERS = {
  "web layout": () => load(layoutLoader, "/audits/audit-1"),
  "web overview": () => load(overviewLoader, "/audits/audit-1/overview"),
  "web activity": () => load(activityLoader, "/audits/audit-1/activity"),
  "web scan": () => load(scanLoader, "/audits/audit-1/scan"),
  "web audits list": () => load(listLoader, "/audits"),
  "audit PDF": () => load(pdfLoader, "/api/audits/audit-1/generate-pdf"),
  "mobile audit": () =>
    load(mobileLoader, "/api/mobile/audits/audit-1?orgId=org-1"),
};

const sessionAssets = (body: AuditBody) =>
  body.session.assets.map(({ asset }) => asset);

/** Every place an audit loader sends all of an asset's custody rows. */
const CUSTODY_ROWS: [
  string,
  keyof typeof LOADERS,
  (body: AuditBody) => AssetWithHolder[],
][] = [
  ["the web layout's session", "web layout", sessionAssets],
  ["the web overview's session", "web overview", sessionAssets],
  ["the web overview's asset list", "web overview", (body) => body.items],
  ["the web activity's session", "web activity", sessionAssets],
  ["the web scan's session", "web scan", sessionAssets],
];

/** The name on each asset's custody rows; null when a row names nobody. */
const namesPerRow = (assets: AssetWithHolder[]) =>
  Object.fromEntries(
    // Every row must survive with its custodian: the web badge prints
    // "private" from it, so a missing one would read as "not in custody".
    assets.map(({ id, custody }) => [
      id,
      custody.map(({ custodian }) => custodian.name || null),
    ])
  );

/** The loaders that send one holder name per expected asset. */
const HOLDER_NAMES: [keyof typeof LOADERS][] = [["web scan"], ["mobile audit"]];

/** The one holder name sent for each expected asset. */
const expectedHolders = (body: AuditBody) =>
  Object.fromEntries(
    body.expectedAssets.map(({ id, custodianName }) => [id, custodianName])
  );

type Workspace = NonNullable<
  Parameters<typeof permissionContext>[0]
>["workspace"];

/** Makes the viewer a member with `role` in a workspace with these toggles. */
function signInAs(role: OrganizationRoles, workspace: Workspace = {}) {
  requirePermission.mockResolvedValue(
    permissionContext({ roles: [role], workspace })
  );
  getMobileUserContext.mockResolvedValue(
    mobileUserContext({ roles: [role], workspace })
  );
}

beforeEach(() => {
  dbState.log = [];
  dbState.read = readAudit;
});

describe.each<[OrganizationRoles]>([["BASE"], ["SELF_SERVICE"]])(
  "audit custody for %s, who sees only their own",
  (role) => {
    beforeEach(() => signInAs(role));

    it.each(Object.entries(LOADERS))(
      "the %s response identifies no other holder",
      async (_name, loadBody) => {
        const response = JSON.stringify(await loadBody());

        expect(OTHER_HOLDERS.filter((text) => response.includes(text))).toEqual(
          []
        );
      }
    );

    it.each(CUSTODY_ROWS)(
      "%s names only the viewer",
      async (_place, name, read) => {
        expect(namesPerRow(read(await LOADERS[name]()))).toEqual({
          "held-by-viewer": ["Vera Viewer"],
          "held-by-colleague": [null],
          "held-by-contractor": [null],
          "shared-pool": [null, "Vera Viewer"],
        });
      }
    );

    it.each(HOLDER_NAMES)(
      "the %s's expected assets name the viewer wherever they hold units",
      async (name) => {
        expect(expectedHolders(await LOADERS[name]())).toEqual({
          "held-by-viewer": "Vera Viewer",
          "held-by-colleague": null,
          "held-by-contractor": null,
          "shared-pool": "Vera Viewer",
        });
      }
    );
  }
);

describe.each<[string, OrganizationRoles, Workspace]>([
  ["an administrator", "ADMIN", {}],
  [
    "BASE in a workspace that shows them custody",
    "BASE",
    { baseUserCanSeeCustody: true },
  ],
  [
    "SELF_SERVICE in a workspace that shows them custody",
    "SELF_SERVICE",
    { selfServiceCanSeeCustody: true },
  ],
])("audit custody for %s", (_viewer, role, workspace) => {
  beforeEach(() => signInAs(role, workspace));

  it.each(CUSTODY_ROWS)("%s names every holder", async (_place, name, read) => {
    expect(namesPerRow(read(await LOADERS[name]()))).toEqual({
      "held-by-viewer": ["Vera Viewer"],
      "held-by-colleague": ["Olaf Colleague"],
      "held-by-contractor": ["Nora Contractor"],
      "shared-pool": ["Olaf Colleague", "Vera Viewer"],
    });
  });

  it.each(HOLDER_NAMES)(
    "the %s's expected assets name the first holder",
    async (name) => {
      expect(expectedHolders(await LOADERS[name]())).toEqual({
        "held-by-viewer": "Vera Viewer",
        "held-by-colleague": "Olaf Colleague",
        "held-by-contractor": "Nora Contractor",
        "shared-pool": "Olaf Colleague",
      });
    }
  );
});
