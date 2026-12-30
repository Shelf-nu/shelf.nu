/**
 * The free plan question while it is switched off, which is the default: no
 * query and no stored row. Everything else runs against a real database.
 *
 * @see {@link file://./service.server.ts}
 * @see {@link file://./../../../test/db/free-plan-question.db.test.ts}
 */
// @vitest-environment node
import { expect, it, vi } from "vitest";
import type * as Env from "~/utils/env";
import {
  getFreePlanQuestion,
  isInAskedHalf,
  recordFreePlanQuestion,
} from "./service.server";

const { touched } = vi.hoisted(() => ({ touched: vi.fn() }));

// why: a developer may have the question switched on in their own environment
vi.mock("~/utils/env", async (importOriginal) => ({
  ...(await importOriginal<typeof Env>()),
  FREE_PLAN_QUESTION_ENABLED: false,
}));

// why: any use of the database is the failure this looks for
vi.mock("~/database/db.server", () => ({
  db: new Proxy(
    {},
    {
      get: (_target, property) => {
        touched(property);
        throw new Error(`Unexpected use of db.${String(property)}`);
      },
    }
  ),
}));

it("does nothing while switched off", async () => {
  // Someone who would be asked if it were on.
  let id = "user-0";
  for (let i = 1; !isInAskedHalf(id); i++) id = `user-${i}`;

  const question = await getFreePlanQuestion({
    user: { id, tierId: "free", sso: false, createdAt: new Date() },
    organization: { id: "org-1", type: "PERSONAL" },
  });
  await recordFreePlanQuestion({
    userId: id,
    report: { intent: "shown", afterFirstAsset: true },
  });

  expect(question).toBeNull();
  expect(touched).not.toHaveBeenCalled();
});
