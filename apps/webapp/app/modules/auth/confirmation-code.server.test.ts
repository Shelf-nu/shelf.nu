/**
 * Emailed confirmation codes: one live code per user and purpose, at most one
 * new code a minute, each code accepted once, a few wrong entries per code,
 * and only for the user, purpose and binding it was issued for.
 *
 * @see {@link file://./confirmation-code.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONFIRMATION_CODE_LOCKOUT_MINUTES,
  CONFIRMATION_CODE_MAX_ATTEMPTS,
  consumeConfirmationCode,
  issueConfirmationCode,
  restoreConfirmationCode,
  withdrawConfirmationCode,
} from "./confirmation-code.server";

type Row = {
  userId: string;
  purpose: string;
  codeHash: string;
  expiresAt: Date;
  sentAt: Date;
  failedAttempts: number;
  spentAt: Date | null;
};

type Where = {
  userId: string;
  purpose: string;
  codeHash: string;
  spentAt?: Date;
};

// why: the database is replaced by a small in-memory table that follows the
// three raw statements (the claim, the wait and the check) and the two Prisma
// calls this module makes, against a clock the tests move.
const fake = vi.hoisted(() => ({
  rows: [] as Row[],
  clock: new Date("2026-12-23T12:00:00.000Z"),
}));
const dbMocks = vi.hoisted(() => {
  const find = (userId: string, purpose: string) =>
    fake.rows.find((r) => r.userId === userId && r.purpose === purpose);
  const matches = (r: Row, w: Where) =>
    r.userId === w.userId &&
    r.purpose === w.purpose &&
    r.codeHash === w.codeHash &&
    (!w.spentAt || r.spentAt?.getTime() === w.spentAt.getTime());
  /**
   * The wait before a row may be replaced, read from the shared
   * `replaceAfter` fragment's values: [maxAttempts, lockoutSeconds,
   * resendSeconds].
   */
  const waitMs = (row: Row, fragment: { values: unknown[] }) => {
    const [max, lockoutSeconds, resendSeconds] = fragment.values as number[];
    return (row.failedAttempts >= max ? lockoutSeconds : resendSeconds) * 1000;
  };
  return {
    $queryRaw: vi.fn((sql: TemplateStringsArray, ...values: unknown[]) => {
      const text = sql.join("?");
      const now = fake.clock.getTime();
      if (text.includes("INSERT INTO")) {
        const [userId, purpose, codeHash, minutes, max, fragment] = values as [
          string,
          string,
          string,
          number,
          number,
          { values: unknown[] },
        ];
        const existing = find(userId, purpose);
        if (
          existing &&
          existing.sentAt.getTime() > now - waitMs(existing, fragment)
        ) {
          return Promise.resolve([]);
        }
        const carried =
          existing && existing.failedAttempts < max
            ? existing.failedAttempts
            : 0;
        const row: Row = {
          userId,
          purpose,
          codeHash,
          expiresAt: new Date(now + minutes * 60_000),
          sentAt: new Date(now),
          failedAttempts: carried,
          spentAt: null,
        };
        fake.rows = fake.rows.filter((r) => r !== existing).concat(row);
        return Promise.resolve([{ sentAt: row.sentAt }]);
      }
      if (text.includes("UPDATE")) {
        const [typedHash, , userId, purpose, maxAttempts] = values as [
          string,
          string,
          string,
          string,
          number,
        ];
        const row = find(userId, purpose);
        if (
          !row ||
          row.spentAt ||
          row.expiresAt.getTime() <= now ||
          row.failedAttempts >= maxAttempts
        ) {
          return Promise.resolve([]);
        }
        if (row.codeHash === typedHash) {
          row.spentAt = new Date(now);
          row.failedAttempts = 0;
        } else {
          row.failedAttempts += 1;
        }
        return Promise.resolve([{ spentAt: row.spentAt }]);
      }
      const [fragment, max, userId, purpose] = values as [
        { values: unknown[] },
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
                  (row.sentAt.getTime() + waitMs(row, fragment) - now) / 1000
                ),
                locked: row.failedAttempts >= max,
              },
            ]
          : []
      );
    }),
    // Follows the withdraw: the code always expires, and its send time is
    // cleared only while tries remain.
    $executeRaw: vi.fn((_sql: TemplateStringsArray, ...values: unknown[]) => {
      const [max, userId, purpose, codeHash] = values as [
        number,
        string,
        string,
        string,
      ];
      const row = find(userId, purpose);
      if (!row || row.codeHash !== codeHash) return Promise.resolve(0);
      row.expiresAt = new Date(0);
      if (row.failedAttempts < max) row.sentAt = new Date(0);
      return Promise.resolve(1);
    }),
    accountConfirmationCode: {
      updateMany: vi.fn(
        ({ where, data }: { where: Where; data: Partial<Row> }) => {
          const hits = fake.rows.filter((r) => matches(r, where));
          hits.forEach((r) => Object.assign(r, data));
          return Promise.resolve({ count: hits.length });
        }
      ),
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

/** A code that is surely not `code`. */
function wrongFor(code: string) {
  return code === "000000" ? "000001" : "000000";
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
      locked: false,
    });

    advance(40);
    expect((await issueConfirmationCode(SETUP)).issued).toBe(true);
  });

  it("still makes the next code wait a minute after the last one was used", async () => {
    const code = await issue(SETUP);
    await consumeConfirmationCode(SETUP, code);

    expect((await issueConfirmationCode(SETUP)).issued).toBe(false);
  });

  it("keeps purposes apart: an email change code does not wait on a setup code", async () => {
    await issue(SETUP);

    expect((await issueConfirmationCode(EMAIL)).issued).toBe(true);
  });

  it("claims the row in one statement that leaves a recent code alone", async () => {
    await issue(SETUP);

    const sql = dbMocks.$queryRaw.mock.calls[0][0].join("?");
    expect(sql).toMatch(/ON CONFLICT \("userId", "purpose"\) DO UPDATE/);
    expect(sql).toMatch(/"spentAt" = NULL/);
    expect(sql).toMatch(/WHERE "AccountConfirmationCode"\."sentAt"/);
  });

  it("says so in a ShelfError when the database fails", async () => {
    dbMocks.$queryRaw.mockRejectedValueOnce(new Error("db down"));

    await expect(issueConfirmationCode(SETUP)).rejects.toMatchObject({
      name: "ShelfError",
    });
  });
});

/** Whether spending the code succeeds. */
async function spends(
  scope: Parameters<typeof consumeConfirmationCode>[0],
  code: string
) {
  return (await consumeConfirmationCode(scope, code)) !== null;
}

describe("consumeConfirmationCode", () => {
  it("accepts the live code once, in one statement", async () => {
    const code = await issue(SETUP);

    expect(await spends(SETUP, ` ${code} `)).toBe(true);
    expect(await spends(SETUP, code)).toBe(false);
    const sql = dbMocks.$queryRaw.mock.calls.at(-1)?.[0].join("?");
    expect(sql).toMatch(/UPDATE "AccountConfirmationCode"[\s\S]*RETURNING/);
  });

  it("names the moment this request spent the code", async () => {
    const code = await issue(SETUP);
    advance(30);

    expect(await consumeConfirmationCode(SETUP, code)).toEqual({
      spentAt: new Date("2026-12-23T12:00:30.000Z"),
    });
  });

  it("refuses a wrong code and keeps the live one", async () => {
    const code = await issue(SETUP);

    expect(await spends(SETUP, wrongFor(code))).toBe(false);
    expect(await spends(SETUP, code)).toBe(true);
  });

  it(`stops accepting a code after ${CONFIRMATION_CODE_MAX_ATTEMPTS} wrong entries, and holds back the next for ${CONFIRMATION_CODE_LOCKOUT_MINUTES} minutes`, async () => {
    const code = await issue(SETUP);
    for (let i = 0; i < CONFIRMATION_CODE_MAX_ATTEMPTS; i++) {
      expect(await spends(SETUP, wrongFor(code))).toBe(false);
    }

    expect(await spends(SETUP, code)).toBe(false);

    advance(61);
    expect(await issueConfirmationCode(SETUP)).toEqual({
      issued: false,
      waitSeconds: CONFIRMATION_CODE_LOCKOUT_MINUTES * 60 - 61,
      locked: true,
    });

    advance(CONFIRMATION_CODE_LOCKOUT_MINUTES * 60 - 61);
    const next = await issue(SETUP);
    // The lockout has passed, so the count starts again.
    expect(fake.rows[0].failedAttempts).toBe(0);
    expect(await spends(SETUP, next)).toBe(true);
  });

  it("carries wrong entries over to a new code, so asking again buys no guesses", async () => {
    const first = await issue(SETUP);
    for (let i = 0; i < CONFIRMATION_CODE_MAX_ATTEMPTS - 1; i++) {
      await spends(SETUP, wrongFor(first));
    }
    advance(61);
    const second = await issue(SETUP);

    expect(await spends(SETUP, wrongFor(second))).toBe(false);

    expect(await spends(SETUP, second)).toBe(false);
    expect((await issueConfirmationCode(SETUP)).issued).toBe(false);
  });

  it("starts the count again after a right code", async () => {
    const code = await issue(SETUP);
    for (let i = 0; i < CONFIRMATION_CODE_MAX_ATTEMPTS - 1; i++) {
      await spends(SETUP, wrongFor(code));
    }

    expect(await spends(SETUP, code)).toBe(true);

    expect(fake.rows[0].failedAttempts).toBe(0);
  });

  it("counts wrong entries on the code only, never on the shared lock", async () => {
    const code = await issue(SETUP);

    await spends(SETUP, wrongFor(code));

    expect(fake.rows[0].failedAttempts).toBe(1);
    expect(dbMocks.$queryRaw.mock.calls.at(-1)?.[0].join("?")).not.toMatch(
      /MfaCodeLock/
    );
  });

  it("refuses an expired code", async () => {
    const code = await issue(SETUP);
    advance(10 * 60);

    expect(await spends(SETUP, code)).toBe(false);
  });

  it("refuses a code for another user, purpose or new address", async () => {
    const code = await issue(EMAIL);

    expect(await spends({ ...EMAIL, userId: "u2" }, code)).toBe(false);
    expect(await spends({ ...EMAIL, purpose: "MFA_SETUP" }, code)).toBe(false);
    expect(await spends({ ...EMAIL, binding: "other@example.com" }, code)).toBe(
      false
    );
    // The address is compared without regard to case.
    expect(await spends({ ...EMAIL, binding: "NEW@example.com" }, code)).toBe(
      true
    );
  });

  it("refuses the code a newer one replaced", async () => {
    const first = await issue(SETUP);
    advance(61);
    const second = await issue(SETUP);

    if (first !== second) {
      expect(await spends(SETUP, first)).toBe(false);
    }
    expect(await spends(SETUP, second)).toBe(true);
  });
});

describe("restoreConfirmationCode", () => {
  it("makes a spent code usable again", async () => {
    const code = await issue(EMAIL);
    const spent = await consumeConfirmationCode(EMAIL, code);
    if (!spent) throw new Error("expected the code to be spent");

    await restoreConfirmationCode(EMAIL, code, spent);

    advance(9 * 60);
    expect(await spends(EMAIL, code)).toBe(true);
  });

  it("keeps the original expiry of a code it puts back", async () => {
    const code = await issue(EMAIL);
    advance(5 * 60);
    const spent = await consumeConfirmationCode(EMAIL, code);
    if (!spent) throw new Error("expected the code to be spent");

    await restoreConfirmationCode(EMAIL, code, spent);

    // Ten minutes after it was sent, not after it was put back.
    advance(5 * 60);
    expect(await spends(EMAIL, code)).toBe(false);
  });

  it("never brings back a code once a newer one was sent and used", async () => {
    const first = await issue(SETUP);
    const spent = await consumeConfirmationCode(SETUP, first);
    if (!spent) throw new Error("expected the code to be spent");
    advance(61);
    const second = await issue(SETUP);
    expect(await spends(SETUP, second)).toBe(true);

    await restoreConfirmationCode(SETUP, first, spent);

    expect(await spends(SETUP, first)).toBe(false);
  });

  it("never touches a code issued in the meantime", async () => {
    const first = await issue(SETUP);
    const spent = await consumeConfirmationCode(SETUP, first);
    if (!spent) throw new Error("expected the code to be spent");
    advance(61);
    const second = await issue(SETUP);

    await restoreConfirmationCode(SETUP, first, spent);

    if (first !== second) {
      expect(await spends(SETUP, first)).toBe(false);
    }
    expect(await spends(SETUP, second)).toBe(true);
  });
});

describe("withdrawConfirmationCode", () => {
  it("takes back the unsent code, so another can be sent at once", async () => {
    const code = await issue(SETUP);

    await withdrawConfirmationCode(SETUP, code);

    expect(await spends(SETUP, code)).toBe(false);
    expect((await issueConfirmationCode(SETUP)).issued).toBe(true);
  });

  it("keeps the count of wrong entries, so a failed send never resets the tries", async () => {
    const first = await issue(SETUP);
    await spends(SETUP, wrongFor(first));
    advance(61);
    const second = await issue(SETUP);

    await withdrawConfirmationCode(SETUP, second);

    expect(fake.rows[0].failedAttempts).toBe(1);
  });

  it("keeps the lockout when the tries ran out while the email was failing", async () => {
    const code = await issue(SETUP);
    for (let i = 0; i < CONFIRMATION_CODE_MAX_ATTEMPTS; i++) {
      await spends(SETUP, wrongFor(code));
    }

    await withdrawConfirmationCode(SETUP, code);

    expect(await issueConfirmationCode(SETUP)).toMatchObject({
      issued: false,
      locked: true,
    });
  });

  it("leaves a newer code alone", async () => {
    const first = await issue(SETUP);
    advance(61);
    const second = await issue(SETUP);

    if (first !== second) {
      await withdrawConfirmationCode(SETUP, first);
    }
    expect(await spends(SETUP, second)).toBe(true);
  });
});
