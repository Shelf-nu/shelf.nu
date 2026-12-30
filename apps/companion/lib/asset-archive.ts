/**
 * Archiving an asset from the phone: when the action is offered, why it is
 * blocked before the tap, and the request flow with the model-reservation
 * "Archive anyway" step. The More menu that carries the entry is
 * `assetMoreMenu` in `./out-of-service.ts`.
 *
 * Parity with the web asset page's Archive item
 * (`apps/webapp/app/components/assets/actions-dropdown.tsx`): offered to
 * members holding `asset: update` and `asset: archive` while the asset is
 * active; blocked, with the web's own tooltip words from `@shelf/labels`, when
 * the asset is quantity-tracked, checked out or in custody, or in a kit that is
 * in use. The server (`POST /api/mobile/asset/archive`, `archiveAsset`)
 * enforces the first two itself. The kit reason is checked only in the apps,
 * on the web as here.
 *
 * MIRROR of the conditions around the web's Archive item (the reasons' words
 * are shared, not copied). Cosmetic only: the server decides what is
 * archived. Extraction target: a pure
 * `packages/*` asset module (none yet).
 *
 * Must stay free of React Native, Expo and `@/` imports: its test runs under
 * Node's test runner.
 *
 * @see ./asset-archive.test.ts
 * @see {@link file://./../hooks/use-archive-actions.ts} the asset screen's hook
 */

import {
  archiveAssetBlockedReason,
  MODEL_SHORTFALL_REASON,
} from "@shelf/labels";
import type { ApiErrorDetails } from "./api/error-details";
import { markAssetChanged } from "./asset-refresh";
import { markKitChanged } from "./kit-refresh";
import type { ReloadResult } from "./refresh-on-refusal";
import { isUnconfirmedRequest, serverLacksRoute } from "./request-outcome";

/**
 * Shown when the server has no archive route. True for Shelf Cloud and
 * self-hosted servers alike.
 */
export const ARCHIVE_UNAVAILABLE_MESSAGE =
  "Archiving isn't available on this server yet.";

/**
 * Whether the asset detail offers "Archive Asset" at all. Mirrors the web,
 * where the item sits in the `asset: update` group and needs `asset: archive`
 * (admins and owners). An archived asset offers Reinstate instead.
 *
 * @param options.canUpdate - holds `asset: update`
 * @param options.canArchive - holds `asset: archive`
 * @param options.isArchived - the asset is archived already
 */
export function canOfferArchive({
  canUpdate,
  canArchive,
  isArchived,
}: {
  canUpdate: boolean;
  canArchive: boolean;
  isArchived: boolean;
}): boolean {
  return canUpdate && canArchive && !isArchived;
}

/** The part of an asset payload the archive check reads. */
type ArchiveCheckAsset = {
  status: string;
  /** Present while someone holds the asset in custody. */
  custody: unknown;
  /** `status` is absent on servers that do not send it: read as not in use. */
  kit: { status?: string } | null;
};

/**
 * Why this asset cannot be archived yet, or `null` when it can. The same
 * words, in the same order, as the web's disabled Archive item.
 *
 * The server refuses every status other than `AVAILABLE`, so every such
 * status is blocked here. The web reads "in use" as checked out or holding a
 * custody row, and a member of a kit in use as the kit's case; an asset marked
 * in custody with neither (no custody row, no kit in use) gets the in-use
 * reason too, rather than a tap the server refuses.
 *
 * @param asset - the asset detail payload
 * @param isQtyTracked - the asset tracks units (`QUANTITY_TRACKED`)
 */
export function archiveBlockedReason(
  asset: ArchiveCheckAsset,
  isQtyTracked: boolean
): string | null {
  const kitStatus = asset.kit?.status;
  const isInUnavailableKit =
    kitStatus !== undefined && kitStatus !== "AVAILABLE";
  return archiveAssetBlockedReason({
    isQuantityTracked: isQtyTracked,
    isInUse:
      asset.status === "CHECKED_OUT" ||
      Boolean(asset.custody) ||
      (asset.status !== "AVAILABLE" && !isInUnavailableKit),
    isInUnavailableKit,
  });
}

/** What `apiFetch` answers for one archive request. */
export type ArchiveAnswer<T> = {
  data: T | null;
  error: string | null;
  errorDetails?: ApiErrorDetails | null;
  status?: number;
  /** No request was made: the session failed its checks first. */
  notSent?: true;
};

/**
 * A request that did not change the asset as far as the app knows: a refusal
 * the server answered, or, with `uncertain`, one that ended without a clear
 * answer (`isUnconfirmedRequest`) and may have been applied anyway. `notSent`
 * marks a tap that sent nothing: no request at all, or an "Archive anyway"
 * after the refusal it answers. Nothing changed anywhere.
 */
export type FailedRequest = {
  kind: "failed";
  message: string;
  uncertain?: true;
  notSent?: true;
};

/** How an archive attempt ended. */
export type ArchiveOutcome<T> =
  | { kind: "archived"; data: T }
  /** The user declined "Archive anyway". */
  | { kind: "cancelled" }
  | FailedRequest;

/**
 * Added to the message of a request without a clear answer. It claims neither
 * the change nor a reload: the asset may no longer be on screen, and the
 * reload behind this alert can fail without a word. Pulling down either shows
 * the current state or says that loading failed.
 */
export const UNCONFIRMED_NOTE =
  "It may still have gone through. Open the asset and pull down to refresh before you try again.";

/** Said when a confirm is tapped after the screen behind it moved. */
export const SCREEN_MOVED_MESSAGE =
  "The screen changed, so nothing was sent. Open the asset and try again.";

/**
 * Said when an action starts while a change to another asset is still being
 * sent.
 */
export const OTHER_CHANGE_RUNNING_MESSAGE =
  "Shelf is still saving a change to another asset, so nothing was sent. Try again in a moment.";

/** What a confirm tapped after the screen moved ends as. */
const SCREEN_MOVED: FailedRequest = {
  kind: "failed",
  notSent: true,
  message: SCREEN_MOVED_MESSAGE,
};

/**
 * Said instead of "Archive anyway" when the shortfall answer arrives behind
 * another screen, or that prompt is confirmed after the screen moved, was
 * covered, or the account signed out.
 */
export const SHORTFALL_ELSEWHERE_MESSAGE =
  "Archiving it would leave model reservations short, so nothing was changed. Open the asset and archive it again to decide.";

/**
 * The alert title for a failed request. It names the asset, since the answer
 * can arrive over another screen. A refusal says so; a request without a clear
 * answer does not claim the change failed.
 *
 * @param failure - the failed request
 * @param action - what was asked for
 * @param assetTitle - the asset the request was sent for
 */
export function failureTitle(
  failure: FailedRequest,
  action: "archive" | "reinstate",
  assetTitle: string
): string {
  return failure.uncertain
    ? `Couldn't confirm the change to "${assetTitle}"`
    : `Couldn't ${action} "${assetTitle}"`;
}

/**
 * Turns an answer without data into a failed request, flagging it uncertain
 * when the server may have applied it all the same.
 *
 * @param answer - the request's answer
 * @param message - what to show for it
 */
export function failedRequest(
  answer: ArchiveAnswer<unknown>,
  message: string
): FailedRequest {
  if (answer.notSent) return { kind: "failed", message, notSent: true };
  if (!isUnconfirmedRequest(answer)) return { kind: "failed", message };
  // "Server error (502)" comes without a full stop.
  const sentence = /[.!?]$/.test(message) ? message : `${message}.`;
  return {
    kind: "failed",
    message: `${sentence} ${UNCONFIRMED_NOTE}`,
    uncertain: true,
  };
}

/**
 * The message for a refused archive: the server's own words, except for a
 * server without the route, whose 404 or 405 carries no mobile error envelope
 * (a 404 WITH the envelope is the service's "asset not found", shown as is).
 *
 * @param answer - the failed request's answer
 */
export function archiveFailureMessage(answer: ArchiveAnswer<unknown>): string {
  if (serverLacksRoute(answer)) return ARCHIVE_UNAVAILABLE_MESSAGE;
  return answer.error ?? "Couldn't archive the asset.";
}

/**
 * Archives an asset, asking before overriding a model-reservation warning.
 *
 * Sends once unconfirmed. If the server answers with the shortfall reason, the
 * archive was refused and rolled back; `confirmShortfall` shows the server's
 * message and resolves `true` to resend as confirmed, `false` to stop with
 * nothing changed. Every other refusal ends the attempt with its message.
 * Nothing is sent when the screen no longer shows the scope captured as the
 * confirm opened. A confirm or a shortfall that comes too late for that ends
 * as a failure that says so, since the user did ask for the archive.
 *
 * @param options.send - posts the archive; `true` confirms the shortfall
 * @param options.confirmShortfall - asks the user, with the server's message
 * @param options.whenInForeground - resolves once the app is on screen; the
 *   shortfall is asked only then, about the screen shown at that moment
 * @param options.isStillHere - from {@link captureRequestScope}: the screen
 *   still shows the workspace and asset the request was sent for
 * @param options.mustNotAsk - whether another screen or tab covers this one, or
 *   the account that asked has signed out: the shortfall is then not asked and
 *   "Archive anyway" sends nothing. The first request is sent regardless: its
 *   confirm named the asset
 * @returns the outcome; never throws for a refusal
 */
export async function runArchive<T>({
  send,
  confirmShortfall,
  whenInForeground,
  isStillHere,
  mustNotAsk,
}: {
  send: (confirmModelShortfall: boolean) => Promise<ArchiveAnswer<T>>;
  confirmShortfall: (message: string) => Promise<boolean>;
  whenInForeground: () => Promise<void>;
  isStillHere: () => boolean;
  mustNotAsk: () => boolean;
}): Promise<ArchiveOutcome<T>> {
  // The scope was captured when the confirm opened; a screen that moved
  // behind it shows another asset, so the tap is not taken as meant for this
  // one, and nothing is sent.
  if (!isStillHere()) return SCREEN_MOVED;
  const first = await send(false);
  if (first.data) return { kind: "archived", data: first.data };

  if (first.errorDetails?.reason !== MODEL_SHORTFALL_REASON) {
    return failedRequest(first, archiveFailureMessage(first));
  }

  // The warning names bookings and models, not the asset. Over another screen,
  // or one that now shows another asset or workspace, "Archive anyway" cannot
  // be taken to mean the asset the request was sent for. So it is not asked
  // there, nor once the account whose bookings it names has signed out, and a
  // confirm given after any of these sends nothing and says so. The refused
  // archive changed nothing; the cost is one retry.
  const notAsked: FailedRequest = {
    kind: "failed",
    message: SHORTFALL_ELSEWHERE_MESSAGE,
  };
  const canAsk = () => isStillHere() && !mustNotAsk();
  await whenInForeground();
  if (!canAsk()) return notAsked;

  const goAhead = await confirmShortfall(first.errorDetails.message);
  if (!goAhead) return { kind: "cancelled" };
  if (!canAsk()) return { ...notAsked, notSent: true };

  const confirmed = await send(true);
  if (confirmed.data) return { kind: "archived", data: confirmed.data };
  return failedRequest(confirmed, archiveFailureMessage(confirmed));
}

/**
 * What an archive or reinstate request was about: the active workspace and
 * the asset on screen when it was sent.
 */
export type RequestScope = {
  workspaceId: string | undefined;
  assetId: string;
};

/**
 * Captures the scope a request starts in and returns the one check every
 * answer goes through before it lands: does the screen still show that
 * workspace and that asset? A member can switch workspace, or a deep link can
 * reuse the asset screen for another asset, while a request runs; its answer
 * then belongs to a screen that no longer exists.
 *
 * @param read - reads the scope the screen shows now (from a ref updated on
 *   every render, not from the request's closure)
 * @returns a check that is `true` while the screen still shows the scope the
 *   request started in
 */
export function captureRequestScope(read: () => RequestScope): () => boolean {
  const started = read();
  return () => {
    const now = read();
    return (
      now.workspaceId === started.workspaceId && now.assetId === started.assetId
    );
  };
}

/**
 * Reinstates an asset once the user confirmed, unless the screen moved behind
 * the confirm (the scope was captured when it opened).
 *
 * @param options.send - posts the reinstate
 * @param options.isStillHere - from {@link captureRequestScope}
 * @returns how it ended, for {@link landArchiveChange}
 */
export async function runReinstate({
  send,
  isStillHere,
}: {
  send: () => Promise<ArchiveAnswer<unknown>>;
  isStillHere: () => boolean;
}): Promise<ArchiveChangeResult> {
  if (!isStillHere()) return SCREEN_MOVED;
  const answer = await send();
  if (answer.data) return { kind: "changed", archivedAt: null };
  return failedRequest(answer, answer.error ?? "Couldn't reinstate the asset.");
}

/** How an archive or reinstate request ended, for {@link landArchiveChange}. */
export type ArchiveChangeResult =
  | FailedRequest
  /** The user stopped it, and the server changed nothing. */
  | { kind: "cancelled" }
  /** The server changed the asset; `archivedAt` is `null` after a reinstate. */
  | { kind: "changed"; archivedAt: string | null };

/**
 * Lands the answer to an archive or reinstate on the screen.
 *
 * What the user has to know is said wherever they are: a failure through
 * `showFailure`, and an accepted change through `onAccepted`, before any
 * reload. Every step that touches the screen runs only while `isStillHere`
 * holds, and is checked again after each await:
 * - a failure reloads the asset, which has usually changed elsewhere;
 * - a change applies the answer's `archivedAt` before the quiet reload, so a
 *   failed reload still shows the new state, then calls `onChanged` (the
 *   success haptic) with what the reload resolved to.
 *
 * Once a request was sent, the asset and the kit it belongs to are marked
 * changed whatever the screen shows, so the list and the kit read them again
 * on their next focus: after a change, after a refusal (the asset usually
 * changed elsewhere), and after no answer (the change may have landed). A tap
 * that sent nothing (`notSent`) only shows why: either no request was made, or
 * the one before it was refused for a model shortfall and rolled back.
 *
 * @param result - how the request ended
 * @param options.assetId - the asset the request was sent for
 * @param options.kitId - the kit that asset belongs to, if any
 * @param options.isStillHere - from {@link captureRequestScope}
 * @param options.showFailure - shows a failed request (title from
 *   {@link failureTitle})
 * @param options.onAccepted - runs as soon as the server has changed the asset
 * @param options.apply - puts `archivedAt` on the asset shown on this screen
 * @param options.refetch - reloads that asset quietly
 * @param options.onChanged - runs after a change has landed on this screen
 */
export async function landArchiveChange(
  result: ArchiveChangeResult,
  {
    assetId,
    kitId,
    isStillHere,
    showFailure,
    onAccepted,
    apply,
    refetch,
    onChanged,
  }: {
    assetId: string;
    kitId: string | null;
    isStillHere: () => boolean;
    showFailure: (failure: FailedRequest) => void;
    onAccepted?: () => void;
    apply: (archivedAt: string | null) => void;
    refetch: () => Promise<ReloadResult>;
    onChanged: (reloaded: ReloadResult) => void;
  }
): Promise<void> {
  if (result.kind === "cancelled") return;
  if (result.kind === "failed") showFailure(result);
  if (result.kind === "failed" && result.notSent) return;

  markAssetChanged(assetId);
  if (kitId) markKitChanged(kitId);
  if (result.kind === "changed") onAccepted?.();
  if (!isStillHere()) return;

  if (result.kind === "failed") {
    await refetch();
    return;
  }

  apply(result.archivedAt);
  const reloaded = await refetch();
  if (isStillHere()) onChanged(reloaded);
}
