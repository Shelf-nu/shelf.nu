/**
 * Mention queue workers
 *
 * Runs the two mention jobs, each on its own queue:
 * - `fanOut` on `QueueNames.mentionQueue`: writes a role mention's members'
 *   mentions ({@link fanOutRoleMention}).
 * - `email` on `QueueNames.mentionEmailQueue`: the delayed mention email
 *   ({@link deliverMentionEmail}). It sends its emails itself, never through
 *   the shared email queue, so a large role mention never delays a booking or
 *   invite email that is waiting there for a retry.
 *
 * A failing job is rethrown so pg-boss retries it within the `retryLimit` set
 * when it was queued. When its last attempt fails it is first logged to
 * Sentry with its ids, so a role mention that reaches nobody, or an email
 * that never goes, is seen and can be fixed by hand. An attempt that expires
 * instead of failing is retried or dropped by pg-boss without that log.
 * Nothing sweeps for it.
 *
 * @see {@link file://./fan-out.server.ts} the fan-out job
 * @see {@link file://./mention-email.server.ts} the email job
 * @see {@link file://../../entry.server.tsx} where the worker is registered
 */
import type PgBoss from "pg-boss";
import { checkExhaustiveSwitch } from "~/utils/check-exhaustive-switch";
import { ShelfError } from "~/utils/error";
import { isLastAttempt } from "~/utils/job-retry";
import { Logger } from "~/utils/logger";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import { fanOutRoleMention } from "./fan-out.server";
import { deliverMentionEmail } from "./mention-email.server";
import type { MentionJob } from "./types";

/**
 * A mention is only useful while fresh, so the worker polls every five
 * seconds rather than at the scheduler default of five minutes, like the push
 * worker. `includeMetadata` gives each job its retry count, which is how the
 * handler knows an attempt is the last.
 */
const MENTION_WORKER_OPTIONS = {
  newJobCheckIntervalSeconds: 5,
  teamSize: 10,
  teamConcurrency: 5,
  includeMetadata: true,
} as const;

/**
 * The email worker runs one job at a time per machine, and each job sends its
 * emails one after another with a pause between them
 * (`MENTION_EMAIL_SEND_INTERVAL_MS`), so mention emails reach the mail server
 * at a steady, bounded rate however many people a comment names. It fetches
 * up to five jobs per poll: pg-boss waits out the poll interval after each
 * fetch, and most email jobs send nothing (the person already read the
 * comment), so one job per poll would cap the queue at twelve jobs a minute.
 * A machine stopped mid-batch leaves the jobs it fetched but did not start
 * active until their expiry (30 minutes from the fetch); pg-boss then retries
 * them, so those emails go out late, never twice.
 */
const MENTION_EMAIL_WORKER_OPTIONS = {
  newJobCheckIntervalSeconds: 5,
  teamSize: 5,
  teamConcurrency: 1,
  includeMetadata: true,
} as const;

/**
 * Runs one job's body.
 *
 * @param job - The job's data
 * @throws When the job fails, so pg-boss retries
 */
async function runMentionJob(job: MentionJob): Promise<void> {
  switch (job.kind) {
    case "fanOut":
      await fanOutRoleMention(job);
      return;
    case "email":
      await deliverMentionEmail(job);
      return;
    default:
      checkExhaustiveSwitch(job);
      throw new ShelfError({
        cause: null,
        message: "Unknown mention job kind.",
        additionalData: { kind: String((job as { kind: unknown }).kind) },
        label: "Notification",
      });
  }
}

/**
 * The ids a failed job is logged with: enough to find what it was for and
 * fix it by hand.
 *
 * @param job - The job's data
 * @returns The ids
 */
function jobIds(job: MentionJob): Record<string, string | undefined> {
  return job.kind === "fanOut"
    ? {
        kind: job.kind,
        roleMentionId: job.roleMentionId,
        bookingNoteId: job.bookingNoteId,
        organizationId: job.organizationId,
      }
    : {
        kind: job.kind,
        bookingNoteId: job.bookingNoteId,
        roleMentionId: job.roleMentionId,
        organizationId: job.organizationId,
      };
}

/**
 * Handles one pg-boss job: runs it, and when it fails, logs it on its last
 * attempt and rethrows so pg-boss retries (or, after the last, fails it).
 *
 * @param job - The job, with its retry metadata
 * @throws The job's own failure, always
 */
export async function handleMentionJob(
  job: PgBoss.JobWithMetadata<MentionJob>
): Promise<void> {
  try {
    await runMentionJob(job.data);
  } catch (cause) {
    if (isLastAttempt(job)) {
      Logger.error(
        new ShelfError({
          cause,
          message: "A mention job failed after exhausting all retries.",
          additionalData: {
            ...jobIds(job.data),
            retryCount: job.retrycount,
            retryLimit: job.retrylimit,
          },
          label: "Notification",
        })
      );
    }
    throw cause;
  }
}

/** Registers the mention queue workers. Call once at boot. */
export async function registerMentionWorkers() {
  await scheduler.work<MentionJob>(
    QueueNames.mentionQueue,
    MENTION_WORKER_OPTIONS,
    handleMentionJob
  );
  await scheduler.work<MentionJob>(
    QueueNames.mentionEmailQueue,
    MENTION_EMAIL_WORKER_OPTIONS,
    handleMentionJob
  );
}
