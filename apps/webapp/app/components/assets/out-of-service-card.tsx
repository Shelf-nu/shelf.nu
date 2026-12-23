/**
 * Out-of-Service Card
 *
 * The first card in the asset Overview's right-hand column while the asset is
 * out of service. It takes the place of the "Available for bookings" card:
 * an out-of-service asset cannot be booked whatever that switch says, and the
 * switch comes back with its stored setting once the asset is put back.
 *
 * The card leads with the reason (folded to three lines with "Show more" when
 * longer), then says who took the asset out and when, and whether it comes
 * back available for bookings, and offers a small "Put back in service" to
 * members holding `asset: out-of-service`. Every role that can see the asset
 * sees the card. The expected-back date and its "Overdue" mark are on the
 * header line beside the status badge, which every tab shows.
 *
 * Not drawn for an archived asset: archived wins, as on the status badge, and
 * the header says when it was archived. Reinstating brings the card back.
 *
 * @see {@link file://../../routes/_layout+/assets.$assetId.overview.tsx}
 * @see {@link file://./out-of-service-since.tsx}
 */
import { useEffect, useId, useRef, useState } from "react";
import {
  ASSET_DISPLAY_STATE_LABELS,
  OUT_OF_SERVICE_ACTION_LABELS,
} from "@shelf/labels";
import { WrenchIcon } from "lucide-react";
import { useOutletContext } from "react-router";
import { useCanTakeAssetsOutOfService } from "~/hooks/use-can-take-assets-out-of-service";
import { tw } from "~/utils/tw";
import type { UserNameFields } from "~/utils/user";
import { resolveUserDisplayName } from "~/utils/user";
import type { OutOfServiceColumns } from "./asset-status-badge/out-of-service-fields";
import { PutBackInServiceDialog } from "./put-back-in-service-dialog";
import { Button } from "../shared/button";
import { Card } from "../shared/card";
import { DateS } from "../shared/date";

/** The asset as the asset page's loader hands it over. */
export type OutOfServiceCardAsset = OutOfServiceColumns & {
  id: string;
  title: string;
  archivedAt: Date | string | null;
  /** Who took it out; null once that member has been removed. */
  outOfServiceBy: UserNameFields | null;
};

/**
 * The card's read-only line for the stored "Available for bookings" switch.
 * With the switch off it warns that the asset returns not bookable. With it on
 * the line says how the asset can be booked: a kit member is booked only
 * through its kit (`isIndividualKitMember`), any other asset on its own.
 *
 * @param availableToBook - The stored switch
 * @param isKitMember - Whether the asset belongs to a kit
 */
function outOfServiceBookableLine(
  availableToBook: boolean,
  isKitMember: boolean
): string {
  if (!availableToBook) {
    return 'Comes back not bookable: "Available for bookings" is off.';
  }
  return isKitMember
    ? "Comes back available for bookings as part of its kit."
    : "Comes back available for bookings.";
}

/** Props for {@link OutOfServiceCard}. */
type OutOfServiceCardProps = {
  asset: OutOfServiceCardAsset;
  /**
   * Where focus goes after a put-back from the card: the put-back removes the
   * card, its button included, so the page names an element that stays.
   */
  focusAfterPutBack: () => HTMLElement | null;
  /**
   * The asset's stored "Available for bookings" switch, shown read-only: the
   * switch is hidden while the asset is out of service, and putting it back
   * leaves the switch as it is.
   */
  availableToBook: boolean;
  /** Whether the asset belongs to a kit, which is what gets booked then. */
  isKitMember: boolean;
};

/**
 * What the asset page layout hands its tabs through `<Outlet context>`, so
 * the Overview tab draws the card from the layout's asset without loading it
 * again.
 */
export type OutOfServiceOutletContext = Omit<
  OutOfServiceCardProps,
  "availableToBook" | "isKitMember"
>;

/**
 * Reads {@link OutOfServiceOutletContext} inside a tab of the asset page.
 *
 * @returns The asset and the focus target the layout passes down
 */
export function useOutOfServiceOutletContext(): OutOfServiceOutletContext {
  return useOutletContext<OutOfServiceOutletContext>();
}

/**
 * Whether the card is drawn: the asset is out of service and not archived.
 *
 * @param asset - The asset's out-of-service and archive columns
 * @returns True while the card shows
 */
export function showsOutOfServiceCard(asset: {
  outOfServiceAt: Date | string | null;
  archivedAt: Date | string | null;
}): boolean {
  return !!asset.outOfServiceAt && !asset.archivedAt;
}

/**
 * Renders the card, or nothing while the asset is in service or archived.
 *
 * @param props - See {@link OutOfServiceCardProps}
 */
export function OutOfServiceCard({
  asset,
  focusAfterPutBack,
  availableToBook,
  isKitMember,
}: OutOfServiceCardProps) {
  if (!showsOutOfServiceCard(asset)) return null;
  return (
    <OutOfServiceCardShown
      asset={asset}
      focusAfterPutBack={focusAfterPutBack}
      availableToBook={availableToBook}
      isKitMember={isKitMember}
    />
  );
}

/**
 * The card while it is drawn. The put-back dialog's open flag lives here, so
 * it goes when the card goes: a put-back that lands unmounts the dialog with
 * the card, before the dialog can report itself closed.
 *
 * @param props - See {@link OutOfServiceCardProps}; the asset is out of
 *   service and not archived
 */
function OutOfServiceCardShown({
  asset,
  focusAfterPutBack,
  availableToBook,
  isKitMember,
}: OutOfServiceCardProps) {
  const canPutBack = useCanTakeAssetsOutOfService();
  const [isPutBackOpen, setIsPutBackOpen] = useState(false);
  const putBackButtonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const byName = resolveUserDisplayName(asset.outOfServiceBy);
  const since = asset.outOfServiceAt ? (
    <DateS date={asset.outOfServiceAt} />
  ) : null;

  return (
    <Card className="my-3 py-3 md:border">
      {/* Everything sits in the column beside the icon, as on the kit and
          location cards: the reason first, since it is what the reader came
          for, then who and when, then the action. */}
      <section aria-labelledby={titleId} className="flex items-start gap-3">
        <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-error-50/50">
          <div className="flex size-7 items-center justify-center rounded-full bg-error-100">
            <WrenchIcon className="size-4 text-error-600" aria-hidden />
          </div>
        </div>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
          <h3 id={titleId} className="text-sm font-semibold text-gray-900">
            {ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE}
          </h3>
          <OutOfServiceReason reason={asset.outOfServiceReason ?? ""} />
          <p className="text-xs text-gray-500">
            {byName ? (
              <>
                By {byName} on {since}
              </>
            ) : (
              <>Since {since}</>
            )}
          </p>
          <p className="text-xs text-gray-500">
            {outOfServiceBookableLine(availableToBook, isKitMember)}
          </p>
          {canPutBack ? (
            <Button
              ref={putBackButtonRef}
              type="button"
              variant="secondary"
              size="xs"
              className="mt-2"
              onClick={() => setIsPutBackOpen(true)}
            >
              {OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK}
            </Button>
          ) : null}
        </div>
      </section>

      {canPutBack && isPutBackOpen ? (
        <PutBackInServiceDialog
          assetId={asset.id}
          assetTitle={asset.title}
          open={isPutBackOpen}
          onOpenChange={setIsPutBackOpen}
          // Cancel leaves the card, and its button, on screen.
          returnFocusTo={() => putBackButtonRef.current ?? focusAfterPutBack()}
        />
      ) : null}
    </Card>
  );
}

/**
 * The reason, folded to three lines. "Show more" appears only when the text
 * runs past them, which is measured in the browser because it depends on the
 * column's width; the server render shows the folded text without the
 * toggle.
 *
 * @param props.reason - The reason as the member wrote it
 */
function OutOfServiceReason({ reason }: { reason: string }) {
  const textRef = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [runsLong, setRunsLong] = useState(false);
  const textId = useId();

  useEffect(() => {
    const text = textRef.current;
    // Measured only while folded: unfolded, the text never overflows, and the
    // toggle must stay so it can fold the text again.
    if (!text || expanded) return;
    const measure = () =>
      setRunsLong(text.scrollHeight > text.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [reason, expanded]);

  return (
    <div className="flex w-full flex-col items-start gap-0.5">
      {/* `break-words`: a long link or serial in the reason wraps inside the
          card instead of running past it. */}
      <p
        id={textId}
        ref={textRef}
        className={tw(
          "w-full break-words text-sm text-gray-700",
          !expanded && "line-clamp-3"
        )}
      >
        {reason}
      </p>
      {runsLong ? (
        <Button
          type="button"
          variant="link"
          className="text-sm font-medium text-gray-700 underline hover:text-gray-900"
          aria-expanded={expanded}
          aria-controls={textId}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? "Show less" : "Show more"}
        </Button>
      ) : null}
    </div>
  );
}
