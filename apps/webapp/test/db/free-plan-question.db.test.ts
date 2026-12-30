/**
 * The free plan question against a real database: who is asked, what is stored,
 * and that the split between the two halves can be repeated in SQL.
 *
 * @see {@link file://./../../app/modules/free-plan-question/service.server.ts}
 */
import type { Prisma } from "@prisma/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  ASK_WITHIN_MS,
  ASK_WITHOUT_ASSET_AFTER_MS,
  getFreePlanQuestion,
  isInAskedHalf,
  recordFreePlanQuestion,
} from "~/modules/free-plan-question/service.server";
import { MULTI_PERSON_TEAM_SIZES } from "~/modules/onboarding/constants";
import { getTestDb } from "./client";

// why: the question is off unless this is set, and env is read at import
vi.mock("~/utils/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/utils/env")>()),
  FREE_PLAN_QUESTION_ENABLED: true,
}));

const db = getTestDb();
const PREFIX = "fpq-test-";
let counter = 0;

/** An id in the wanted half, unique within this run. */
function idInHalf(asked: boolean) {
  let id: string;
  do id = `${PREFIX}${counter++}`;
  while (isInAskedHalf(id) !== asked);
  return id;
}

/** Stores a person with their personal workspace and onboarding answers. */
async function seedPerson({
  asked = true,
  teamSize = MULTI_PERSON_TEAM_SIZES[0],
  user = {},
}: {
  asked?: boolean;
  teamSize?: string | null;
  user?: Partial<Prisma.UserUncheckedCreateInput>;
} = {}) {
  const id = idInHalf(asked);
  const person = await db.user.create({
    data: {
      id,
      email: `${id}@example.com`,
      username: id,
      ...user,
      businessIntel: { create: { teamSize } },
    },
  });
  const organization = await db.organization.create({
    data: { name: "ZZ Test", type: "PERSONAL", userId: id },
  });
  return { user: person, organization };
}

afterEach(async () => {
  await db.asset.deleteMany({ where: { userId: { startsWith: PREFIX } } });
  await db.organization.deleteMany({
    where: { userId: { startsWith: PREFIX } },
  });
  await db.user.deleteMany({ where: { id: { startsWith: PREFIX } } });
});
afterAll(() => db.$disconnect());

describe("getFreePlanQuestion", () => {
  it("asks a new team on the free plan after a few minutes", async () => {
    const question = await getFreePlanQuestion(await seedPerson());

    expect(question?.hasAsset).toBe(false);
    expect(question?.askInMs).toBeGreaterThan(0);
    expect(question?.askInMs).toBeLessThanOrEqual(ASK_WITHOUT_ASSET_AFTER_MS);
    expect(question?.expiresInMs).toBeGreaterThan(0);
    expect(question?.expiresInMs).toBeLessThanOrEqual(ASK_WITHIN_MS);
  });

  it("reports the first asset", async () => {
    const person = await seedPerson();
    await db.asset.create({
      data: {
        title: "ZZ Test asset",
        userId: person.user.id,
        organizationId: person.organization.id,
      },
    });

    expect((await getFreePlanQuestion(person))?.hasAsset).toBe(true);
  });

  it.each([
    ["is in the other half", { asked: false }],
    ["uses Shelf alone", { teamSize: "Just me (1)" }],
    ["did not say how many will use it", { teamSize: null }],
    ["already used a trial", { user: { usedFreeTrial: true } }],
    ["was invited", { user: { createdWithInvite: true } }],
    ["signs in with SSO", { user: { sso: true } }],
    ["is on a paid plan", { user: { tierId: "tier_2" as const } }],
    [
      "signed up more than a day ago",
      { user: { createdAt: new Date(Date.now() - ASK_WITHIN_MS - 1000) } },
    ],
  ])("does not ask someone who %s", async (_reason, seed) => {
    expect(await getFreePlanQuestion(await seedPerson(seed))).toBeNull();
  });

  it("does not ask inside a team workspace", async () => {
    const { user, organization } = await seedPerson();
    expect(
      await getFreePlanQuestion({
        user,
        organization: { ...organization, type: "TEAM" },
      })
    ).toBeNull();
  });
});

describe("recordFreePlanQuestion", () => {
  /** What is stored for one person. */
  const stored = (userId: string) =>
    db.freePlanQuestion.findUnique({ where: { userId } });

  it("keeps asking after it was only shown", async () => {
    const person = await seedPerson();
    await recordFreePlanQuestion({
      userId: person.user.id,
      report: { intent: "shown", afterFirstAsset: true },
    });

    expect(await stored(person.user.id)).toMatchObject({
      afterFirstAsset: true,
      answeredAt: null,
      closedAt: null,
    });
    expect(await getFreePlanQuestion(person)).not.toBeNull();
  });

  it("stores the first answer, never asks again, and ignores later reports", async () => {
    const person = await seedPerson();
    const userId = person.user.id;
    await recordFreePlanQuestion({
      userId,
      report: {
        intent: "answer",
        afterFirstAsset: false,
        reason: "other",
        detail: "We only have ten things",
      },
    });
    await recordFreePlanQuestion({
      userId,
      report: {
        intent: "answer",
        afterFirstAsset: true,
        reason: "too_expensive",
      },
    });
    await recordFreePlanQuestion({
      userId,
      report: { intent: "close", afterFirstAsset: true },
    });

    expect(await stored(userId)).toMatchObject({
      afterFirstAsset: false,
      reason: "other",
      detail: "We only have ten things",
      closedAt: null,
    });
    expect(await getFreePlanQuestion(person)).toBeNull();
  });

  it("never asks again after it was closed", async () => {
    const person = await seedPerson();
    await recordFreePlanQuestion({
      userId: person.user.id,
      report: { intent: "close", afterFirstAsset: false },
    });

    expect((await stored(person.user.id))?.closedAt).not.toBeNull();
    expect(await getFreePlanQuestion(person)).toBeNull();
  });

  it("stores nothing typed when the account is deleted meanwhile", async () => {
    const { user } = await seedPerson();
    const userId = user.id;
    await recordFreePlanQuestion({
      userId,
      report: { intent: "shown", afterFirstAsset: false },
    });

    let answer: Promise<void> | undefined;
    await db.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { deletedAt: new Date() },
      });
      // Arrives while the deletion is still open.
      answer = recordFreePlanQuestion({
        userId,
        report: {
          intent: "answer",
          afterFirstAsset: false,
          reason: "other",
          detail: "personal text",
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await answer;

    expect(await stored(userId)).toMatchObject({ reason: null, detail: null });
  });

  it("keeps typed text only with the answer it belongs to", async () => {
    const { user } = await seedPerson();
    await recordFreePlanQuestion({
      userId: user.id,
      report: {
        intent: "answer",
        afterFirstAsset: false,
        reason: "look_around",
        detail: "leftover",
      },
    });
    expect((await stored(user.id))?.detail).toBeNull();
  });
});

describe("isInAskedHalf", () => {
  it("matches the SQL in the service's documentation", async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `split-${i}`);
    const rows = await db.$queryRaw<{ id: string; asked: boolean }[]>`
      SELECT id, left(encode(sha256(convert_to(id, 'UTF8')), 'hex'), 1) < '8' AS asked
      FROM unnest(${ids}::text[]) AS id`;

    expect(rows).toHaveLength(ids.length);
    for (const { id, asked } of rows) expect(isInAskedHalf(id)).toBe(asked);
    const share = rows.filter(({ asked }) => asked).length / rows.length;
    expect(share).toBeGreaterThan(0.4);
    expect(share).toBeLessThan(0.6);
  });
});
