/**
 * The badge on a running booking's item row naming when the item is needed
 * next, and by which booking.
 *
 * Rendered only while the booking is ONGOING or OVERDUE: that is when the
 * item is out and the next reservation decides by when it has to be back.
 * The data comes from the booking page loader's `nextReservations`. When the
 * reader may see other members' bookings the badge is a link to that
 * booking, reachable by keyboard; otherwise it names no booking.
 *
 * @see {@link file://../../modules/booking/next-reservations.server.ts}
 */
import { useState } from "react";
import type { FocusEvent } from "react";
import { useLoaderData } from "react-router";
import { useDateFormatter } from "~/hooks/use-date-formatter";
import type {
  NextReservation,
  NextReservations,
} from "~/modules/booking/next-reservations.server";
import { AvailabilityBadge } from "./availability-label";
import { Button } from "../shared/button";

/**
 * Read the loader's next reservations, if the page carries them.
 *
 * @returns The map, or `undefined` on pages without it
 */
export function useNextReservations(): NextReservations | undefined {
  const data = useLoaderData<{ nextReservations?: NextReservations }>();
  return data?.nextReservations;
}

/**
 * The next reservation of one asset or kit on the current booking, or
 * nothing when the loader names none for it.
 *
 * Rows on pages whose loader carries no `nextReservations` render nothing
 * and touch no formatting preference, so the row works wherever it is
 * mounted.
 *
 * @param props.kind - Whether `id` names an asset or a kit
 * @param props.id - The asset or kit id
 */
export function NextReservationBadge({
  kind,
  id,
}: {
  kind: "asset" | "kit";
  id: string;
}) {
  const nextReservations = useNextReservations();
  const next =
    kind === "kit"
      ? nextReservations?.byKitId[id]
      : nextReservations?.byAssetId[id];
  if (!next) return null;
  return <NeededBadge kind={kind} next={next} />;
}

/** The badge itself, formatted in the reader's date preferences. */
function NeededBadge({
  kind,
  next,
}: {
  kind: "asset" | "kit";
  next: NextReservation;
}) {
  const { formatDateTime } = useDateFormatter();
  const from = formatDateTime(next.from);
  // On an overdue booking the next reservation may already have started.
  const alreadyStarted = new Date(next.from).getTime() <= Date.now();
  const holder = next.bookingId ? next.bookingName : "Another booking";
  // The chip's tooltip, opened from here when the chip sits in a link: the
  // link takes the focus, so the chip cannot tell that a keyboard reader has
  // arrived. Hover and Escape still reach it through `onOpenChange`.
  const [explained, setExplained] = useState(false);
  const linked = Boolean(next.bookingId);
  const badge = (
    <AvailabilityBadge
      badgeText={alreadyStarted ? `Needed since ${from}` : `Needed ${from}`}
      tooltipTitle="Reserved next by another booking"
      // Wrapped in a link below when the booking can be opened: the link is
      // the tab stop then, and its label says what the chip says.
      focusable={!linked}
      open={linked ? explained : undefined}
      onOpenChange={linked ? setExplained : undefined}
      tooltipContent={
        alreadyStarted
          ? `${holder} has had this ${kind} reserved since ${from}. Check it in as soon as possible.`
          : `${holder} has this ${kind} reserved from ${from}. It has to be checked in before then.`
      }
    />
  );

  // The link is the badge itself: one tab stop that opens the booking and,
  // while it holds keyboard focus, shows the chip's explanation. Not a link
  // when the reader may not see that booking.
  return next.bookingId ? (
    <Button
      to={`/bookings/${next.bookingId}`}
      target="_blank"
      variant="inherit"
      className="inline-block rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-500"
      // Only keyboard focus opens the explanation: a click focuses the link
      // too, and the booking it opens in a new tab would come back to a
      // tooltip left showing.
      onFocus={(event: FocusEvent<HTMLElement>) => {
        if (event.currentTarget.matches(":focus-visible")) setExplained(true);
      }}
      onBlur={() => setExplained(false)}
      // The label carries the tooltip's instruction too: the tooltip is not
      // tied to the link for a screen reader, so this is where it gets it.
      aria-label={`Needed ${alreadyStarted ? "since" : "from"} ${from} by ${
        next.bookingName
      }. ${
        alreadyStarted
          ? "Check it in as soon as possible"
          : "It has to be checked in before then"
      }. Open that booking`}
    >
      {badge}
    </Button>
  ) : (
    badge
  );
}
