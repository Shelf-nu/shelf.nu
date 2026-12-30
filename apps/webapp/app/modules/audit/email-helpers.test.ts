/**
 * Tests for the audit emails and the pushes sent beside them: who each one
 * reaches and what it says.
 *
 * @see {@link file://./email-helpers.ts}
 */
import { sendEmail, sendEmailAndWait } from "~/emails/mail.server";
import { sendPush } from "~/modules/push/service.server";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { Logger } from "~/utils/logger";
import {
  sendAuditAssignedEmail,
  sendAuditAssignedPush,
  sendAuditCompletedEmail,
  sendAuditOverdueEmail,
  sendAuditReminderEmail,
} from "./email-helpers";
import { summarizeAudit } from "./quantity";

// @vitest-environment node

// why: sending mail is a network call; the test reads what would be sent
vi.mock("~/emails/mail.server", () => ({
  sendEmail: vi.fn(),
  // The assignment email is awaited so its sender can pace a fan-out.
  sendEmailAndWait: vi.fn().mockResolvedValue(true),
}));

// why: sendPush queues a pg-boss job; the queue and delivery are the push
// module's concern and have their own tests
vi.mock("~/modules/push/service.server", () => ({
  sendPush: vi.fn().mockResolvedValue(undefined),
}));

// why: the assignment email reads the assignee's format preferences from the
// database
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById: vi.fn(),
}));

// why: every send logs; keep test output quiet
vi.mock("~/utils/logger", () => ({
  Logger: { info: vi.fn(), error: vi.fn() },
}));

/** A person with no format prefs of their own. */
function person(id: string, firstName: string) {
  return {
    id,
    email: `${id}@example.com`,
    firstName,
    lastName: null,
    displayName: null,
    dateFormat: null,
    timeFormat: null,
    weekStart: null,
    timeZone: null,
  };
}

const assignees = [
  { userId: "user-a", user: person("user-a", "Ana") },
  { userId: "user-b", user: person("user-b", "Ben") },
];

const audit = {
  id: "audit-1",
  name: "Q4 count",
  description: null,
  status: "ACTIVE",
  dueDate: new Date("2026-11-05T09:00:00Z"),
  organizationId: "org-1",
  organization: {
    name: "Test Org",
    customEmailFooter: null,
    owner: { email: "owner@example.com" },
  },
  _count: { assets: 3 },
  createdBy: person("creator-1", "Cora"),
  assignments: assignees,
};

const hints = { timeZone: "UTC", locale: "en-US" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("sendAuditAssignedPush", () => {
  it("pushes to the assignee, with the due date in their format", () => {
    sendAuditAssignedPush({
      audit,
      assigneeUserId: "user-a",
      prefs: {
        dateFormat: "DD_MM_YYYY",
        timeFormat: "H24",
        weekStartsOn: 1,
        timeZone: "Europe/Berlin",
      },
    });

    expect(vi.mocked(sendPush).mock.calls).toEqual([
      [
        {
          userIds: ["user-a"],
          organizationId: "org-1",
          category: "audits",
          title: `🔍 You've been assigned to audit: "Q4 count"`,
          body: "Due on 05/11/2026, 10:00",
          url: "/audits/audit-1/overview?orgId=org-1",
        },
      ],
    ]);
  });
});

describe("sendAuditAssignedEmail", () => {
  beforeEach(() => {
    vi.mocked(resolveUserFormatPrefsById).mockResolvedValue({
      dateFormat: "DD_MM_YYYY",
      timeFormat: "H24",
      weekStartsOn: 1,
      timeZone: "UTC",
    });
  });

  /** Sends the assignment email to user-a. */
  const sendToAna = () =>
    sendAuditAssignedEmail({
      audit,
      assigneeEmail: "user-a@example.com",
      assigneeName: "Ana",
      assigneeUserId: "user-a",
      hints,
    });

  it("emails the assignee and leaves the push to sendAuditAssignedPush", async () => {
    await sendToAna();

    expect(sendEmailAndWait).toHaveBeenCalledOnce();
    expect(vi.mocked(sendEmailAndWait).mock.calls[0][0].subject).toBe(
      `🔍 You've been assigned to audit: "Q4 count" - shelf.nu`
    );
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("logs the hand-off when the email was sent or queued", async () => {
    vi.mocked(sendEmailAndWait).mockResolvedValueOnce(true);

    await sendToAna();

    expect(Logger.info).toHaveBeenCalledWith(
      expect.stringContaining("Audit assignment email handed off for Ana")
    );
  });

  it("logs no hand-off when both the send and the enqueue failed", async () => {
    // sendEmailAndWait has already logged both failures as errors.
    vi.mocked(sendEmailAndWait).mockResolvedValueOnce(false);

    await sendToAna();

    expect(Logger.info).not.toHaveBeenCalled();
  });

  it("logs a failure for that recipient, sends no push and does not throw", async () => {
    const lookupDown = new Error("connection lost");
    vi.mocked(resolveUserFormatPrefsById).mockRejectedValueOnce(lookupDown);

    await expect(
      sendAuditAssignedEmail({
        audit,
        assigneeEmail: "user-a@example.com",
        assigneeName: "Ana",
        assigneeUserId: "user-a",
        hints,
      })
    ).resolves.toBeUndefined();

    expect(sendEmailAndWait).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
    expect(Logger.error).toHaveBeenCalledTimes(1);
    expect(Logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: lookupDown,
        message: "Failed to send audit assignment email",
        additionalData: {
          auditId: "audit-1",
          assigneeEmail: "user-a@example.com",
          assigneeName: "Ana",
        },
      })
    );
  });
});

describe("sendAuditReminderEmail", () => {
  it("emails each assignee and pushes once to them all", async () => {
    sendAuditReminderEmail({
      audit,
      assignees,
      hints,
      reminder: "REMINDER_4H",
    });

    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(2));
    expect(vi.mocked(sendEmail).mock.calls.map(([p]) => p.subject)).toEqual([
      `🔔 Audit due in 4 hours: "Q4 count" - shelf.nu`,
      `🔔 Audit due in 4 hours: "Q4 count" - shelf.nu`,
    ]);
    expect(vi.mocked(sendPush).mock.calls).toEqual([
      [
        {
          userIds: ["user-a", "user-b"],
          organizationId: "org-1",
          category: "audits",
          title: `🔔 Audit due in 4 hours: "Q4 count"`,
          body: "Make sure it's finished before it's due.",
          url: "/audits/audit-1/overview?orgId=org-1",
        },
      ],
    ]);
  });
});

describe("sendAuditOverdueEmail", () => {
  it("emails each recipient and pushes once to them all", async () => {
    sendAuditOverdueEmail({
      audit,
      recipients: [
        { ...audit.createdBy, userId: "creator-1" },
        { ...assignees[0].user, userId: "user-a" },
      ],
      hints,
    });

    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(2));
    expect(vi.mocked(sendEmail).mock.calls.map(([p]) => p.subject)).toEqual([
      `⚠️ Audit overdue: "Q4 count" - shelf.nu`,
      `⚠️ Audit overdue: "Q4 count" - shelf.nu`,
    ]);
    // Not every reader may complete a shared audit, so nobody is told to.
    for (const [{ text }] of vi.mocked(sendEmail).mock.calls) {
      expect(text).toContain(
        `The audit "Q4 count" is now overdue. Make sure it's finished as soon as possible.`
      );
    }
    expect(vi.mocked(sendPush).mock.calls).toEqual([
      [
        {
          userIds: ["creator-1", "user-a"],
          organizationId: "org-1",
          category: "audits",
          title: `⚠️ Audit overdue: "Q4 count"`,
          body: "Make sure it's finished as soon as possible.",
          url: "/audits/audit-1/overview?orgId=org-1",
        },
      ],
    ]);
  });
});

describe("sendAuditCompletedEmail", () => {
  it("states the result, telling a pool counted short from one found", async () => {
    // One expected 2-unit pool, scanned and counted at 0.
    sendAuditCompletedEmail({
      audit,
      assigneesToNotify: [assignees[0]],
      hints,
      completedAt: new Date("2026-11-04T09:00:00Z"),
      wasOverdue: false,
      result: summarizeAudit({
        isAuditCompleted: true,
        lines: { expected: 1, found: 1, missing: 0, unexpected: 0 },
        rows: [
          {
            expected: true,
            status: "FOUND",
            expectedQuantity: 2,
            foundQuantity: 0,
          },
        ],
      }),
    });

    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    const { text, html } = vi.mocked(sendEmail).mock.calls[0][0];
    expect(text).toContain(
      [
        "Result:",
        "Found: 0 of 1 expected asset",
        "Counted short: 1",
        "Missing: 0",
        "Unexpected: 0",
        "Units: 0 of 2 found, 2 short.",
      ].join("\n")
    );
    expect(html).toContain("Counted short: 1");
    expect(html).toContain("Units: 0 of 2 found, 2 short.");
  });
});
