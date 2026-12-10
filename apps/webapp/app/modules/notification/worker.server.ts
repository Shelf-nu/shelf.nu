/**
 * Notification queue worker
 *
 * Registers the pg-boss worker for `QueueNames.notificationQueue` and hands
 * each job to `deliverNotification`, or to `deliverMentionEmail` when it is a
 * delayed mention email.
 *
 * A failing job is logged on its last attempt only and always rethrown, so
 * pg-boss retries it within the `retryLimit` set when it was queued.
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
import { deliverMentionEmail } from "./mention-email.server";
import { deliverNotification, deliverNotifications } from "./service.server";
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

/**
 * Registers the notification queue worker. Call once at server start, after
 * the scheduler is initialised.
 */
export async function registerNotificationWorkers() {
  await scheduler.work<NotificationJob>(
    QueueNames.notificationQueue,
    NOTIFICATION_WORKER_OPTIONS,
    handleNotificationJob
  );
}
