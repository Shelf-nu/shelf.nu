/**
 * Emailed confirmation codes: one live code per user and purpose, at most one
 * new code a minute, each code accepted once, and only for the user, purpose
 * and binding it was issued for.
 *
 * @see {@link file://./confirmation-code.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  consumeConfirmationCode,
  isConfirmationCodeValid,
  issueConfirmationCode,
  withdrawConfirmationCode,
} from "./confirmation-code.server";

type Row = {
  userId: string;
  purpose: string;
  codeHash: string;
  expiresAt: Date;
  sentAt: Date;
};

type Where = {
  userId: string;
  purpose: string;
  codeHash: string;
  expiresAt?: { gt: Date };
};

// why: the database is replaced by a small in-memory table that follows the
// two raw statements (the claim and the wait) and the two Prisma calls this
// module makes, against a clock the tests move.
const fake = vi.hoisted(() => ({
  rows: [] as Row[],
  clock: new Date("2026-12-23T12:00:00.000Z"),
}));
const dbMocks = vi.hoisted(() => {
  const key = (userId: string, purpose: string) => `${userId}:${purpose}`;
  const find = (userId: string, purpose: string) =>
    fake.rows.find((r) => key(r.userId, r.purpose) === key(userId, purpose));
  const matches = (r: Row, w: Where) =>
    r.userId === w.userId &&
    r.purpose === w.purpose &&
    r.codeHash === w.codeHash &&
    (!w.expiresAt || r.expiresAt > w.expiresAt.gt);
  return {
    $queryRaw: vi.fn((sql: TemplateStringsArray, ...values: unknown[]) => {
      const text = sql.join("?");
      const now = fake.clock.getTime();
      if (text.includes("INSERT INTO")) {
        const [userId, purpose, codeHash, minutes, resendSeconds] = values as [
          string,
          string,
          string,
          number,
          number,
        ];
        const existing = find(userId, purpose);
        if (
          existing &&
          existing.sentAt.getTime() > now - resendSeconds * 1000
        ) {
          return Promise.resolve([]);
        }
        const row = {
          userId,
          purpose,
          codeHash,
          expiresAt: new Date(now + minutes * 60_000),
          sentAt: new Date(now),
        };
        fake.rows = fake.rows.filter((r) => r !== existing).concat(row);
        return Promise.resolve([{ sentAt: row.sentAt }]);
      }
      const [resendSeconds, userId, purpose] = values as [
        number,
        string,
        string,
      ];
      const row = find(userId, purpose);
      return Promise.resolve(
        row
          ? [
              {
                waitSeconds: Math.ceil(
                  (row.sentAt.getTime() + resendSeconds * 1000 - now) / 1000
                ),
              },
            ]
          : []
      );
    }),
    accountConfirmationCode: {
      count: vi.fn(({ where }: { where: Where }) =>
        Promise.resolve(fake.rows.filter((r) => matches(r, where)).length)
      ),
      deleteMany: vi.fn(({ where }: { where: Where }) => {
        const before = fake.rows.length;
        fake.rows = fake.rows.filter((r) => !matches(r, where));
        return Promise.resolve({ count: before - fake.rows.length });
      }),
    },
  };
});
vi.mock("~/database/db.server", () => ({ db: dbMocks }));

// why: the hash key comes from the validated environment, not loaded in tests
vi.mock("~/utils/env", () => ({ SESSION_SECRET: "test-session-secret" }));

const SETUP = { userId: "u1", purpose: "MFA_SETUP" as const };
const EMAIL = {
  userId: "u1",
  purpose: "EMAIL_CHANGE" as const,
  binding: "new@example.com",
};

/** Issues a code and returns it, failing the test when none was issued. */
async function issue(scope: Parameters<typeof issueConfirmationCode>[0]) {
  const result = await issueConfirmationCode(scope);
  if (!result.issued) throw new Error("expected a code to be issued");
  return result.code;
}

/** Moves the database clock and the app clock forward together. */
function advance(seconds: number) {
  fake.clock = new Date(fake.clock.getTime() + seconds * 1000);
  vi.setSystemTime(fake.clock);
}

beforeEach(() => {
  fake.rows = [];
  fake.clock = new Date("2026-12-23T12:00:00.000Z");
  vi.useFakeTimers({ now: fake.clock, toFake: ["Date"] });
});

describe("issueConfirmationCode", () => {
  it("issues a 6-digit code and stores only its hash", async () => {
    const code = await issue(SETUP);

    expect(code).toMatch(/^\d{6}$/);
    expect(JSON.stringify(fake.rows)).not.toContain(code);
  });

  it("makes another code wait a minute, by the database clock", async () => {
    await issue(SETUP);
    advance(20);

    expect(await issueConfirmationCode(SETUP)).toEqual({
      issued: false,
      waitSeconds: 40,
    });

    advance(40);
    expect((await issueConfirmationCode(SETUP)).issued).toBe(true);
  });

  it("keeps purposes apart: an email change code does not wait on a setup code", async () => {
    await issue(SETUP);

    expect((await issueConfirmationCode(EMAIL)).issued).toBe(true);
  });

  it("claims the row in one statement that leaves a recent code alone", async () => {
    await issue(SETUP);

    const sql = dbMocks.$queryRaw.mock.calls[0][0].join("?");
    expect(sql).toMatch(/ON CONFLICT \("userId", "purpose"\) DO UPDATE/);
    expect(sql).toMatch(/WHERE "AccountConfirmationCode"\."sentAt"/);
  });

  it("says so in a ShelfError when the database fails", async () => {
    dbMocks.$queryRaw.mockRejectedValueOnce(new Error("db down"));

    await expect(issueConfirmationCode(SETUP)).rejects.toMatchObject({
      name: "ShelfError",
    });
  });
});

describe("consumeConfirmationCode", () => {
  it("accepts the live code once", async () => {
    const code = await issue(SETUP);

    expect(await consumeConfirmationCode(SETUP, ` ${code} `)).toBe(true);
    expect(await consumeConfirmationCode(SETUP, code)).toBe(false);
  });

  it("refuses a wrong code and keeps the live one", async () => {
    const code = await issue(SETUP);
    const wrong = code === "000000" ? "000001" : "000000";

    expect(await consumeConfirmationCode(SETUP, wrong)).toBe(false);
    expect(await consumeConfirmationCode(SETUP, code)).toBe(true);
  });

  it("refuses an expired code", async () => {
    const code = await issue(SETUP);
    advance(10 * 60);

    expect(await consumeConfirmationCode(SETUP, code)).toBe(false);
  });

  it("refuses a code for another user, purpose or new address", async () => {
    const code = await issue(EMAIL);

    expect(
      await consumeConfirmationCode({ ...EMAIL, userId: "u2" }, code)
    ).toBe(false);
    expect(
      await consumeConfirmationCode({ ...EMAIL, purpose: "MFA_SETUP" }, code)
    ).toBe(false);
    expect(
      await consumeConfirmationCode(
        { ...EMAIL, binding: "other@example.com" },
        code
      )
    ).toBe(false);
    // The address is compared without regard to case.
    expect(
      await consumeConfirmationCode(
        { ...EMAIL, binding: "NEW@example.com" },
        code
      )
    ).toBe(true);
  });

  it("refuses the code a newer one replaced", async () => {
    const first = await issue(SETUP);
    advance(61);
    const second = await issue(SETUP);

    if (first !== second) {
      expect(await consumeConfirmationCode(SETUP, first)).toBe(false);
    }
    expect(await consumeConfirmationCode(SETUP, second)).toBe(true);
  });
});

describe("isConfirmationCodeValid", () => {
  it("answers without using the code up", async () => {
    const code = await issue(EMAIL);

    expect(await isConfirmationCodeValid(EMAIL, code)).toBe(true);
    expect(await isConfirmationCodeValid(EMAIL, code)).toBe(true);
    expect(await consumeConfirmationCode(EMAIL, code)).toBe(true);
    expect(await isConfirmationCodeValid(EMAIL, code)).toBe(false);
  });
});

describe("withdrawConfirmationCode", () => {
  it("removes the unsent code, so another can be sent at once", async () => {
    const code = await issue(SETUP);

    await withdrawConfirmationCode(SETUP, code);

    expect((await issueConfirmationCode(SETUP)).issued).toBe(true);
  });

  it("leaves a newer code alone", async () => {
    const first = await issue(SETUP);
    advance(61);
    const second = await issue(SETUP);

    if (first !== second) {
      await withdrawConfirmationCode(SETUP, first);
    }
    expect(await consumeConfirmationCode(SETUP, second)).toBe(true);
  });
});
