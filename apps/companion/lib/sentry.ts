/**
 * Sentry instrumentation for the companion app.
 *
 * Main jobs:
 *  1. `initSentry()` wires up crash and error reporting. Only real phones on a
 *     release build report: dev runs, builds without a DSN (the EAS env var
 *     `EXPO_PUBLIC_SENTRY_DSN`) and simulators or emulators stay silent, and
 *     preview builds report under their own environment.
 *  2. `reportAuditDurabilityEvent()` — emit the specific signals that tell us,
 *     WITHOUT waiting for a user to notice corrupted audit data, whether the
 *     offline → kill → sync path is failing in the field. These are the four
 *     danger points of the scan-durability machinery (#2580/#2586). They're
 *     tagged uniformly so we can build targeted Sentry alerts on them.
 *  3. `reportPushRegistrationFailure()` reports a background push
 *     registration or sign-out unregistration that failed, which the person
 *     would otherwise only notice as a push that never arrives.
 *  4. `reportPickerFailure()` reports a camera or photo picker whose access
 *     request or launch failed, which the person sees only as a notice.
 *
 * @see {@link file://./audit-scan-persistence.ts}
 * @see {@link file://./../hooks/use-scan-queue.ts}
 * @see {@link file://./../hooks/use-audit-init.ts}
 */
import * as Sentry from "@sentry/react-native";
import * as Device from "expo-device";
import * as Updates from "expo-updates";
import type { PickerSource, PickerStep } from "./picker-failure";
import type { PushFailureStage } from "./push/token-record";
import { resolveSentryEnvironment } from "./sentry-environment";
import {
  getActiveServer,
  setIncompleteTeardownReporter,
  subscribeToServerChange,
} from "./server/active-server";

const dsn = process.env.EXPO_PUBLIC_SENTRY_DSN;

/**
 * Initialise Sentry. Safe to call unconditionally: it no-ops without a DSN, in
 * `__DEV__` (Expo Go / Metro sessions) and on simulators or emulators, so
 * developer testing never lands among customer errors.
 */
export function initSentry() {
  if (!dsn || __DEV__) {
    if (__DEV__) console.log("[Sentry] disabled (dev or no DSN)");
    return;
  }
  // Preview and TestFlight builds report under their own environment so QA
  // traffic stays out of production telemetry and durability alerts.
  const environment = resolveSentryEnvironment({
    isDevice: Device.isDevice,
    configuredEnvironment: process.env.EXPO_PUBLIC_SENTRY_ENV,
    channel: Updates.channel,
  });
  if (!environment) return;
  Sentry.init({
    dsn,
    environment,
    // Modest perf sampling — we care about errors + the durability events,
    // not full tracing volume.
    tracesSampleRate: 0.1,
    sendDefaultPii: false,
  });
}

/**
 * Reports that the live Supabase client and the active server disagree.
 *
 * This is a bug, never a user condition, and it is invisible from the outside —
 * the user just sees an unexplained sign-out — so it must reach Sentry rather
 * than only a dev console.
 *
 * Only hosts are sent, never keys or tokens.
 *
 * @param clientUrl - URL the live Supabase client was built with.
 * @param activeSupabaseUrl - Supabase URL of the active server.
 */
export function reportServerMismatch(
  clientUrl: string | null,
  activeSupabaseUrl: string
): void {
  const host = (value: string | null) => {
    if (!value) return "none";
    try {
      return new URL(value).host;
    } catch {
      return "unparseable";
    }
  };
  try {
    Sentry.captureMessage("Supabase client does not match the active server", {
      level: "error",
      tags: { area: "multi-server" },
      extra: {
        clientHost: host(clientUrl),
        activeHost: host(activeSupabaseUrl),
      },
    });
  } catch {
    // Telemetry must never throw into the request path.
  }
  if (__DEV__) {
    console.error(
      "[Server] Supabase client/active-server mismatch:",
      host(clientUrl),
      "vs",
      host(activeSupabaseUrl)
    );
  }
}

/**
 * Tags subsequent Sentry events with the Shelf server the app is connected to,
 * and keeps the tag current across server switches.
 *
 * Call once after `hydrateActiveServer()` resolves — NOT from `initSentry()`,
 * which runs at module scope before the persisted server has been restored and
 * would therefore always report "cloud".
 *
 * why: companion errors from every customer land in one Sentry project. Without
 * this tag an enterprise-only regression is indistinguishable from a cloud one.
 *
 * @returns An unsubscribe function for the server-change listener.
 */
export function trackServerTag(): () => void {
  const apply = () => {
    const server = getActiveServer();
    try {
      Sentry.setTag(
        "server",
        server.isCloud ? "cloud" : new URL(server.baseUrl).host
      );
    } catch {
      // Telemetry setup must never throw into the app.
      Sentry.setTag("server", server.isCloud ? "cloud" : "unknown");
    }
  };
  apply();
  // A server switch tears the outgoing session down and reports an
  // incomplete teardown the same way a sign-out does.
  setIncompleteTeardownReporter(reportSignOutIncomplete);
  const unsubscribe = subscribeToServerChange(apply);
  return () => {
    unsubscribe();
    setIncompleteTeardownReporter(null);
  };
}

/**
 * Attach the current user/org/role to all subsequent Sentry events. Call when
 * the active org (and its roles) resolves, and clear (pass {}) on sign-out.
 * This makes every event — crashes included — self-describing: which org, what
 * role, which user — so an issue can be triaged (org-specific? role-specific?)
 * without re-investigation. IDs/roles only, never names or emails.
 *
 * @param params - identifiers to attach to the Sentry scope
 * @param params.userId - the user id, or null/undefined to clear the user
 * @param params.orgId - the active organization id; null/undefined unsets the tag
 * @param params.role - the user's role(s) in the active org; null/undefined unsets the tag
 * @returns void
 * @throws Never — no-ops when Sentry isn't configured (dev / no DSN)
 */
export function setSentryUser(params: {
  userId?: string | null;
  orgId?: string | null;
  role?: string | null;
}) {
  if (!dsn || __DEV__) return;
  Sentry.setUser(params.userId ? { id: params.userId } : null);
  Sentry.setTag("orgId", params.orgId ?? undefined);
  Sentry.setTag("role", params.role ?? undefined);
}

/**
 * The audit scan-durability danger points. If any of these fire in production,
 * the offline/kill/sync path is being stressed or failing — the exact failure
 * class that otherwise only surfaces as a user reporting wrong audit results.
 */
export type AuditDurabilityEvent =
  /** A scan exhausted its sync retries and was moved to the failed queue. */
  | "scan_sync_failed"
  /** An AsyncStorage write returned false — a scan may not have hit disk. */
  | "scan_persist_failed"
  /** "Resume Previous Session?" was shown — a kill left unsynced scans behind. */
  | "session_recovered"
  /** Audit completion was blocked because scans were still unsynced. */
  | "completion_blocked_unsynced"
  /**
   * A draft with no owning account still holds unsynced scans. It is kept
   * but never offered, because nothing says which account made them.
   */
  | "unowned_draft_kept";

/**
 * Report a durability event to Sentry. No-ops when Sentry isn't configured.
 *
 * @param event - which danger point fired
 * @param context - structured detail (audit/asset ids, counts) — no PII
 * @param level - Sentry severity; defaults to "warning"
 */
export function reportAuditDurabilityEvent(
  event: AuditDurabilityEvent,
  context: Record<string, unknown> = {},
  level: Sentry.SeverityLevel = "warning"
) {
  if (!dsn || __DEV__) return;
  Sentry.captureMessage(`audit-durability: ${event}`, {
    level,
    // One issue per event: the stack this is captured from varies, and
    // grouping by it splits one report across several issues.
    fingerprint: ["audit-durability", event],
    tags: { feature: "audit-scan-durability", durability_event: event },
    extra: context,
  });
}

/**
 * Reports a sign-out that could not confirm the stored session is gone: a
 * delete failed, the session was still found after every delete, or the check
 * timed out. The app still shows the login screen; this makes the case
 * visible. `blockStored: false` marks the worst case, where the block refusing
 * that session could not be stored either, so a restart could restore it.
 *
 * @param server - The Supabase project URL of the client being signed out
 * @param details - Whether the block on the session was stored
 */
export function reportSignOutIncomplete(
  server: string | null,
  { blockStored }: { blockStored: boolean }
): void {
  if (__DEV__) {
    console.warn("[Auth] stored session not confirmed gone after sign-out");
  }
  if (!dsn || __DEV__) return;
  try {
    Sentry.captureMessage("sign-out: stored session not confirmed deleted", {
      level: "error",
      tags: { feature: "auth", block_stored: String(blockStored) },
      extra: { server },
    });
  } catch {
    // Telemetry must never throw into the sign-out path.
  }
}

/**
 * Reports a failed push registration or unregistration.
 *
 * Both run in the background, so a failure is invisible to the person until
 * a push they expected never arrives, or a signed-out phone keeps receiving
 * them. It has to reach Sentry rather than only a dev console. Only the stage
 * and the error message are sent, never the token. The registrar reports
 * each stage at most once per app session.
 *
 * @param stage - Which step failed
 * @param message - The error message from the OS, Expo or the server
 */
export function reportPushRegistrationFailure(
  stage: PushFailureStage,
  message: string
): void {
  if (__DEV__) console.warn(`[Push] ${stage} failed:`, message);
  if (!dsn || __DEV__) return;
  try {
    Sentry.captureMessage(`push-registration: ${stage}`, {
      level: "warning",
      // One issue per stage, whatever stack it is captured from.
      fingerprint: ["push-registration", stage],
      tags: { feature: "push", push_stage: stage },
      extra: { message },
    });
  } catch {
    // Telemetry must never throw into the registration path.
  }
}

/**
 * Reports a camera or photo library picker that failed to open, at the access
 * request or at the launch. The person sees a notice
 * (`describePickerFailure`); this records why, and on which devices, so a
 * picker that keeps failing is visible.
 *
 * @param source - The camera or the photo library
 * @param step - The step that rejected
 * @param error - What it rejected with
 */
export function reportPickerFailure(
  source: PickerSource,
  step: PickerStep,
  error: unknown
): void {
  if (__DEV__) console.warn(`[Picker] ${source} ${step} failed:`, error);
  if (!dsn || __DEV__) return;
  try {
    Sentry.captureMessage(`image-picker: ${source} ${step} failed`, {
      level: "warning",
      // One issue per picker and step, whatever screen opened it.
      fingerprint: ["image-picker", source, step],
      tags: {
        feature: "image-picker",
        picker_source: source,
        picker_step: step,
      },
      extra: {
        message: error instanceof Error ? error.message : String(error),
      },
    });
  } catch {
    // Telemetry must never throw into the photo flow.
  }
}
