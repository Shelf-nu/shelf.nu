/**
 * Which custom fields a bulk activate or deactivate reaches.
 *
 * "Select all" stands for every field matching the list's search, on every
 * page, and never for a field the search hides.
 *
 * @see {@link file://../../../app/routes/api+/custom-fields.bulk-actions.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { findManyFake } from "@helpers/find-many-fake";
import { createActionArgs } from "@mocks/remix";
import { db } from "~/database/db.server";
import { bulkActivateOrDeactivateCustomFields } from "~/modules/custom-field/service.server";
import { action } from "~/routes/api+/custom-fields.bulk-actions";
import { ALL_SELECTED_KEY } from "~/utils/list";
import { requirePermission } from "~/utils/roles.server";

// @vitest-environment node

// why: no database in unit tests; an in-memory table answers the read
vi.mock("~/database/db.server", () => ({
  db: { customField: { findMany: vi.fn() } },
}));

// why: the write is recorded, not run; the list's where clause stays real
vi.mock("~/modules/custom-field/service.server", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("~/modules/custom-field/service.server")
  >()),
  bulkActivateOrDeactivateCustomFields: vi.fn(),
}));

// why: permission resolution reads the membership from the database
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: the plan limit is a database read with its own tests
vi.mock("~/utils/subscription.server", () => ({
  assertUserCanCreateMoreCustomFields: vi.fn(),
  assertWillExceedCustomFieldLimit: vi.fn(),
}));

// why: the toast goes out through a server event stream
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

const FIELDS = [
  { id: "zone-off", name: "ZZ Zone 1", active: false },
  { id: "zone-on", name: "ZZ Zone 2", active: true },
  { id: "lens-off", name: "ZZ Lens", active: false },
  { id: "zone-gone", name: "ZZ Zone 3", active: false, deletedAt: new Date() },
  { id: "zone-other", name: "ZZ Zone 4", active: false, organizationId: "o-2" },
].map((field) => ({ deletedAt: null, organizationId: "o-1", ...field }));

/** Submits the dialog and returns the ids it changed. */
async function submit(intent: string, ids: string[], search: string) {
  const body = new URLSearchParams({ intent, currentSearchParams: search });
  ids.forEach((id, i) => body.append(`customFieldIds[${i}]`, id));

  await action(
    createActionArgs({
      request: new Request("http://localhost/api/custom-fields/bulk-actions", {
        method: "POST",
        body,
      }),
      context: {
        getSession: () => ({ userId: "user-1" }),
      } as unknown as Parameters<typeof action>[0]["context"],
    })
  );

  return vi
    .mocked(bulkActivateOrDeactivateCustomFields)
    .mock.lastCall?.[0].customFields.map((field) => field.id);
}

describe("custom fields bulk actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requirePermission).mockResolvedValue({
      organizationId: "o-1",
      organizations: [],
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);
    vi.mocked(db.customField.findMany).mockImplementation(
      findManyFake(FIELDS) as never
    );
  });

  it.each([
    {
      intent: "bulk-activate",
      ids: [ALL_SELECTED_KEY],
      search: "s=zone&page=2",
      expected: ["zone-off"],
    },
    {
      intent: "bulk-deactivate",
      ids: [ALL_SELECTED_KEY],
      search: "s=zone&page=2",
      expected: ["zone-off", "zone-on"],
    },
    {
      intent: "bulk-activate",
      ids: [ALL_SELECTED_KEY],
      search: "",
      expected: ["zone-off", "lens-off"],
    },
    {
      intent: "bulk-activate",
      ids: ["lens-off", "zone-other"],
      search: "s=zone",
      expected: ["lens-off"],
    },
  ])(
    "$intent of $ids with search '$search' changes $expected",
    async ({ intent, ids, search, expected }) => {
      expect(await submit(intent, ids, search)).toEqual(expected);
    }
  );
});
