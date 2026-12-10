/**
 * Notification queue workers
 *
 * Two workers:
 * - `QueueNames.notificationQueue` runs delivery jobs (one row, or a batch of
 *   rows written together) and delayed mention email jobs. A failing job is
 *   logged on its last attempt only and always rethrown, so pg-boss retries
 *   it within the `retryLimit` set when it was queued.
 * - `QueueNames.notificationSweepQueue` runs the sweep: every
 *   {@link SWEEP_INTERVAL_SECONDS} it runs each function in
 *   {@link NOTIFICATION_SWEEPS}, then queues the next sweep. So a row that
 *   lost its job while the server kept running is delivered, and an overdue
 *   mention email sent, within minutes, not at the next boot.
 *
 * The scheduler runs with `noScheduling` (no pg-boss cron), so the sweep
 * schedules itself: each run queues the next with `startAfter`. The job uses a
 * singleton queue key, so however many servers run, at most one sweep waits
 * in the queue, and the running sweep can still queue its successor.
 *
 * @see {@link file://./service.server.ts} what a delivery job does
 * @see {@link file://./mention-email.server.ts} what a mention email job does
 * @see {@link file://../../entry.server.tsx} where the worker is registered
 */
import type PgBoss from "pg-boss";
import { ShelfError } from "~/utils/error";
import { isLastAttempt } from "~/utils/job-retry";
import { Logger } from "~/utils/logger";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import {
  deliverMentionEmail,
  requeueOverdueMentionEmails,
} from "./mention-email.server";
import {
  deliverNotification,
  deliverNotifications,
  reconcileUnqueuedNotifications,
} from "./service.server";
import type { NotificationJob } from "./types";

/**
 * A notification is only useful while fresh, so the worker polls every five
 * seconds rather than at the scheduler default of five minutes, like the push
 * worker. pg-boss 9 waits out the rest of the interval after every fetch, so
 * one instance runs at most 10 jobs per 5 seconds, 5 at a time.
 */
const NOTIFICATION_WORKER_OPTIONS = {
  newJobCheckIntervalSeconds: 5,
  teamSize: 10,
  teamConcurrency: 5,
  includeMetadata: true,
} as const;

/**
 * Handles one pg-boss job: runs it, and on failure logs on the last attempt
 * and rethrows so pg-boss retries.
 *
 * @param job - The job with retry metadata
 * @throws The job failure, after logging it on the last attempt
 */
export async function handleNotificationJob(
  job: PgBoss.JobWithMetadata<NotificationJob>
) {
  try {
    const { data } = job;
    if (!("kind" in data)) {
      await deliverNotification(data);
    } else if (data.kind === "notificationBatch") {
      await deliverNotifications(data.notificationIds);
    } else {
      await deliverMentionEmail(data);
    }
  } catch (cause) {
    if (isLastAttempt(job)) {
      Logger.error(
        new ShelfError({
          cause,
          message: "Notification job failed after exhausting all retries",
          additionalData: {
            job: job.data,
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

/** How often the sweep runs, in seconds. */
export const SWEEP_INTERVAL_SECONDS = 5 * 60;

/**
 * How old a waiting row must be before the sweep queues it again. Younger
 * rows still have their own job on the way.
 */
const SWEEP_MIN_AGE_MS = 5 * 60 * 1000;

/** The singleton key of the sweep job. */
const SWEEP_JOB_KEY = "notification-sweep";

/**
 * What one sweep does, in order. Each function finds work that was dropped
 * and queues it again; a failure in one is logged and does not stop the rest.
 * A channel that keeps its own waiting state (an email sent after a delay,
 * for example) adds its own function here.
 */
export const NOTIFICATION_SWEEPS: ReadonlyArray<{
  name: string;
  run: () => Promise<unknown>;
}> = [
  {
    name: "undelivered notifications",
    run: () =>
      reconcileUnqueuedNotifications({
        createdBefore: new Date(Date.now() - SWEEP_MIN_AGE_MS),
      }),
  },
  {
    name: "overdue mention emails",
    run: () => requeueOverdueMentionEmails(),
  },
];

/**
 * Queues the next sweep, {@link SWEEP_INTERVAL_SECONDS} from now. A sweep
 * already waiting in the queue makes this a no-op.
 *
 * @returns The queued job's id, or `null` when a sweep is already waiting
 */
export function scheduleNotificationSweep() {
  return scheduler.send(
    QueueNames.notificationSweepQueue,
    {},
    {
      singletonKey: SWEEP_JOB_KEY,
      useSingletonQueue: true,
      startAfter: SWEEP_INTERVAL_SECONDS,
      expireInMinutes: 15,
    }
  );
}

/**
 * Runs one sweep, then queues the next. Never throws: a failing sweep is
 * logged and the next one is still queued, so the chain never stops while
 * the server runs. If queueing the next one fails, the next boot starts the
 * chain again.
 */
export async function handleNotificationSweepJob() {
  for (const sweep of NOTIFICATION_SWEEPS) {
    try {
      await sweep.run();
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message: "A notification sweep failed.",
          additionalData: { sweep: sweep.name },
          label: "Notification",
        })
      );
    }
  }

  try {
    await scheduleNotificationSweep();
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Could not queue the next notification sweep.",
        label: "Notification",
      })
    );
  }
}

/**
 * Registers the notification workers and starts the sweep chain. Call once at
 * server start, after the scheduler is initialised.
 */
export async function registerNotificationWorkers() {
  await scheduler.work<NotificationJob>(
    QueueNames.notificationQueue,
    NOTIFICATION_WORKER_OPTIONS,
    handleNotificationJob
  );
  await scheduler.work(
    QueueNames.notificationSweepQueue,
    { newJobCheckIntervalSeconds: 60 },
    handleNotificationSweepJob
  );
  await scheduleNotificationSweep();
}
