/**
 * Model Units Not Returned
 *
 * Says how many of a model's free units are still out on a booking that should
 * have ended. A reservation is a plan, so those units count as available for a
 * later window; this is the note that keeps "3 available" from reading as
 * "3 on the shelf".
 *
 * Two shapes of the same sentence, for the two kinds of surface that show a
 * model's availability:
 * - {@link ModelUnitsNotReturnedBadge}: a chip with the sentence in its
 *   tooltip, for table rows (the Models tab, the booking page's reservations).
 * - {@link ModelUnitsNotReturnedNote}: the sentence inline, for the rows of the
 *   model booking dialogs.
 *
 * The late bookings are named and linked only when the server sent them, which
 * it does for a member who sees every booking. Everyone else gets the count.
 *
 * @see {@link file://./../../modules/booking-model-request/service.server.ts} `AssetModelUnitsNotReturned`, where the count is measured
 */
import { tw } from "~/utils/tw";
import { AvailabilityBadge } from "./availability-label";
import { Button } from "../shared/button";

/** A model's late units, as the loaders and API routes send them. */
export type ModelUnitsNotReturned = {
  /** How many of the model's available units are not back yet. */
  count: number;
  /** The bookings still holding them. Empty when the viewer may not see them. */
  bookings: Array<{ id: string; name: string; units: number }>;
};

/**
 * The words around the booking names, split so both shapes can put links
 * between them.
 *
 * @param args.count - Late units among the available ones
 * @param args.bookingCount - Bookings named after the lead (0 when hidden)
 * @param args.needed - Whether the reservation cannot be filled without them
 * @returns `lead` (what is late), and `tail` (what that means for the reader)
 */
export function describeUnitsNotReturned({
  count,
  bookingCount,
  needed,
}: {
  count: number;
  bookingCount: number;
  needed: boolean;
}): { lead: string; tail: string } {
  const one = count === 1;
  const where = bookingCount > 1 ? "bookings" : "a booking";
  const verb = one ? "is" : "are";
  const lead = `${count} of the available units ${verb} still out on ${where} that should have ended`;
  const tail = needed
    ? `This reservation needs ${one ? "it" : "them"} back before it starts.`
    : `${one ? "It is" : "They are"} expected back before this booking starts.`;
  return { lead, tail };
}

/**
 * The sentence itself, with each late booking linked when there are any.
 * Links open in a new tab: every surface showing this is a form or a dialog
 * the reader is in the middle of.
 */
function UnitsNotReturnedSentence({
  notReturned,
  needed,
}: {
  notReturned: ModelUnitsNotReturned;
  needed: boolean;
}) {
  const { lead, tail } = describeUnitsNotReturned({
    count: notReturned.count,
    bookingCount: notReturned.bookings.length,
    needed,
  });
  return (
    <>
      {lead}
      {notReturned.bookings.length > 0 ? (
        <>
          {": "}
          {notReturned.bookings.map((booking, index) => (
            <span key={booking.id}>
              {index > 0 ? ", " : null}
              <Button
                to={`/bookings/${booking.id}`}
                target="_blank"
                variant="inherit"
                className="!underline"
              >
                {booking.name}
              </Button>
            </span>
          ))}
        </>
      ) : null}
      {". "}
      {tail}
    </>
  );
}

/** Props shared by both shapes. */
type ModelUnitsNotReturnedProps = {
  /** The model's late units. Nothing renders when there are none. */
  notReturned: ModelUnitsNotReturned | undefined;
  /**
   * Whether the reservation being shown cannot be filled from the units that
   * are back. Changes the closing sentence, and the note's tone.
   */
  needed?: boolean;
  className?: string;
};

/**
 * A chip reading "N not returned yet", with the full sentence in its tooltip.
 *
 * @param props - See {@link ModelUnitsNotReturnedProps}
 * @returns The chip, or nothing when no available unit is late
 */
export function ModelUnitsNotReturnedBadge({
  notReturned,
  needed = false,
  className,
}: ModelUnitsNotReturnedProps) {
  if (!notReturned || notReturned.count === 0) return null;
  return (
    <AvailabilityBadge
      badgeText={`${notReturned.count} not returned yet`}
      tooltipTitle="Available, but not back yet"
      tooltipContent={
        <span>
          <UnitsNotReturnedSentence notReturned={notReturned} needed={needed} />
        </span>
      }
      // Amber is the badge's own palette and means the reservation depends on
      // the late units. When it does not, the chip is information only.
      className={tw(
        needed ? null : "border-gray-200 bg-gray-50 text-gray-700",
        className
      )}
    />
  );
}

/**
 * The sentence as a line of text, amber when the reservation needs the late
 * units and gray when it does not.
 *
 * @param props - See {@link ModelUnitsNotReturnedProps}
 * @param props.id - Lets the row's input point `aria-describedby` at the note
 * @returns The line, or nothing when no available unit is late
 */
export function ModelUnitsNotReturnedNote({
  notReturned,
  needed = false,
  className,
  id,
}: ModelUnitsNotReturnedProps & { id?: string }) {
  if (!notReturned || notReturned.count === 0) return null;
  return (
    <p
      id={id}
      className={tw(
        "text-xs",
        needed ? "font-medium text-warning-700" : "text-gray-500",
        className
      )}
    >
      <UnitsNotReturnedSentence notReturned={notReturned} needed={needed} />
    </p>
  );
}
