/* eslint-disable no-console */
import { PassThrough } from "stream";

import { createReadableStreamFromReadable } from "@react-router/node";
import * as Sentry from "@sentry/react-router";
import { isbot } from "isbot";
import { renderToPipeableStream } from "react-dom/server";
import { ServerRouter } from "react-router";
import type { AppLoadContext, EntryContext } from "react-router";
import { registerEmailWorkers } from "./emails/email.worker.server";
import { registerAddonTrialWorkers } from "./modules/addon-trial/worker.server";
import { registerAssetImportWorkers } from "./modules/asset-import/worker.server";
import { reconcileRecurringReminders } from "./modules/asset-reminder/chain.server";
import { regierAssetWorkers } from "./modules/asset-reminder/worker.server";
import { registerAuditWorkers } from "./modules/audit/worker.server";
import { registerBookingWorkers } from "./modules/booking/worker.server";
import { registerLinkPreviewWorkers } from "./modules/link-preview/worker.server";
import { reconcileUnqueuedNotifications } from "./modules/notification/service.server";
import { registerNotificationWorkers } from "./modules/notification/worker.server";
import { registerPushWorkers } from "./modules/push/worker.server";
import { startNotificationBus } from "./utils/emitter/notification-bus.server";
import { ShelfError } from "./utils/error";
import { Logger } from "./utils/logger";
import * as schedulerService from "./utils/scheduler.server";
export * from "../server";

// === start: register scheduler and workers ===
schedulerService
  .init()
  .then(() =>
    Promise.all([
      registerBookingWorkers()
        .then(() => console.log("Booking workers registered"))
        .catch((cause) => {
          Logger.error(
            new ShelfError({
              cause,
              message:
                "Something went wrong while registering booking workers.",
              label: "Scheduler",
            })
          );
        }),
      regierAssetWorkers()
        .then(() => console.log("Asset workers registered"))
        .catch((cause) => {
          Logger.error(
            new ShelfError({
              cause,
              message: "Something went wrong while registering asset workers.",
              label: "Scheduler",
            })
          );
        }),
      registerEmailWorkers()
        .then(() => console.log("Email workers registered"))
        .catch((cause) => {
          Logger.error(
            new ShelfError({
              cause,
              message: "Something went wrong while registering email workers.",
              label: "Scheduler",
            })
          );
        }),
      registerAuditWorkers()
        .then(() => console.log("Audit workers registered"))
        .catch((cause) => {
          Logger.error(
            new ShelfError({
              cause,
              message: "Something went wrong while registering audit workers.",
              label: "Scheduler",
            })
          );
        }),
      registerAssetImportWorkers()
        .then(() => console.log("Asset import workers registered"))
        .catch((cause) => {
          Logger.error(
            new ShelfError({
              cause,
              message:
                "Something went wrong while registering asset import workers.",
              label: "Scheduler",
            })
          );
        }),
      registerAddonTrialWorkers()
        .then(() => console.log("Addon trial workers registered"))
        .catch((cause) => {
          Logger.error(
            new ShelfError({
              cause,
              message:
                "Something went wrong while registering addon trial workers.",
              label: "Scheduler",
            })
          );
        }),
      registerPushWorkers()
        .then(() => console.log("Push workers registered"))
        .catch((cause) => {
          Logger.error(
            new ShelfError({
              cause,
              message: "Something went wrong while registering push workers.",
              label: "Scheduler",
            })
          );
        }),
      registerLinkPreviewWorkers()
        .then(() => console.log("Link preview workers registered"))
        .catch((cause) => {
          Logger.error(
            new ShelfError({
              cause,
              message:
                "Something went wrong while registering link preview workers.",
              label: "Scheduler",
            })
          );
        }),
      registerNotificationWorkers()
        .then(() => console.log("Notification workers registered"))
        .catch((cause) => {
          Logger.error(
            new ShelfError({
              cause,
              message:
                "Something went wrong while registering notification workers.",
              label: "Scheduler",
            })
          );
        }),
    ])
  )
  .then(() =>
    /**
     * Boot-time safety net for recurring reminders (no cron by design):
     * re-arms series whose self-rescheduling chain died. Runs after worker
     * registration so a re-armed overdue job can be picked up immediately.
     */
    reconcileRecurringReminders()
      .then(({ scanned, rearmed }) => {
        if (scanned > 0) {
          Logger.info(
            `Recurring reminders reconciled: ${rearmed}/${scanned} chains re-armed`
          );
        }
      })
      .catch((cause) => {
        Logger.error(
          new ShelfError({
            cause,
            message:
              "Something went wrong while reconciling recurring reminders.",
            label: "Scheduler",
          })
        );
      })
  )
  .then(() =>
    /**
     * Boot-time safety net for notifications: queues every row whose delivery
     * job never ran (a crash right after the commit, a failed queue write).
     * Runs after worker registration so the jobs are picked up immediately.
     */
    reconcileUnqueuedNotifications()
      .then(({ scanned, queued }) => {
        if (scanned > 0) {
          Logger.info(
            `Notifications reconciled: ${queued}/${scanned} queued for delivery`
          );
        }
      })
      .catch((cause) => {
        Logger.error(
          new ShelfError({
            cause,
            message: "Something went wrong while reconciling notifications.",
            label: "Scheduler",
          })
        );
      })
  )
  .finally(() => {
    // eslint-disable-next-line no-console
    console.log("Scheduler and workers registration completed");
  })
  .catch((cause) => {
    Logger.error(
      new ShelfError({
        cause,
        message: "Scheduler crash",
        label: "Scheduler",
      })
    );
  });
// === end: register scheduler and workers ===

// Cross-machine toast delivery; boot never waits on the database connection
startNotificationBus().catch((cause) => {
  Logger.error(
    new ShelfError({
      cause,
      message: "Notification bus crash",
      label: "Notification",
    })
  );
});

/**
 * Handle errors that are not handled by a loader or action try/catch block.
 *
 * If this happen, you will have Sentry logs with a `Unhandled` tag and `unhandled.remix.server` as origin.
 *
 */
export const handleError = Sentry.createSentryHandleError({
  logErrors: false,
});

const ABORT_DELAY = 5000;

// Stream timeout for v3_singleFetch
export const streamTimeout = 5000;

function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  reactRouterContext: EntryContext,
  // This is ignored so we can keep it in the template for visibility.  Feel
  // free to delete this parameter in your app if you're not using it!
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  loadContext: AppLoadContext
) {
  return isbot(request.headers.get("user-agent") || "")
    ? handleBotRequest(
        request,
        responseStatusCode,
        responseHeaders,
        reactRouterContext
      )
    : handleBrowserRequest(
        request,
        responseStatusCode,
        responseHeaders,
        reactRouterContext
      );
}

function handleBotRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  reactRouterContext: EntryContext
) {
  return new Promise((resolve, reject) => {
    let shellRendered = false;
    const { pipe, abort } = renderToPipeableStream(
      <ServerRouter context={reactRouterContext} url={request.url} />,
      {
        onAllReady() {
          shellRendered = true;
          const body = new PassThrough();
          const stream = createReadableStreamFromReadable(body);

          responseHeaders.set("Content-Type", "text/html");

          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            })
          );

          pipe(body);
        },
        onShellError(error: unknown) {
          reject(error);
        },
        onError(error: unknown) {
          responseStatusCode = 500;
          // Log streaming rendering errors from inside the shell.  Don't log
          // errors encountered during initial shell rendering since they'll
          // reject and get logged in handleDocumentRequest.
          if (shellRendered) {
            console.error(error);
          }
        },
      }
    );

    setTimeout(abort, ABORT_DELAY);
  });
}

function handleBrowserRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  reactRouterContext: EntryContext
) {
  return new Promise((resolve, reject) => {
    let shellRendered = false;
    const { pipe, abort } = renderToPipeableStream(
      <ServerRouter context={reactRouterContext} url={request.url} />,
      {
        onShellReady() {
          shellRendered = true;
          const body = new PassThrough();
          const stream = createReadableStreamFromReadable(body);

          responseHeaders.set("Content-Type", "text/html");

          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            })
          );

          pipe(body);
        },
        onShellError(error: unknown) {
          reject(error);
        },
        onError(error: unknown) {
          responseStatusCode = 500;
          // Log streaming rendering errors from inside the shell.  Don't log
          // errors encountered during initial shell rendering since they'll
          // reject and get logged in handleDocumentRequest.
          if (shellRendered) {
            console.error(error);
          }
        },
      }
    );

    setTimeout(abort, ABORT_DELAY);
  });
}

// Wrap with Sentry so server errors/transactions are reported.
export default Sentry.wrapSentryHandleRequest(handleRequest);
