import { useCallback, useRef, useState } from "react";
import type { BookingStatus, Tag } from "@prisma/client";
import {
  archivedAssetsRefusal,
  BOOKING_RESERVE_BLOCKED_LABELS,
} from "@shelf/labels";
import { useAtom } from "jotai";
import { DateTime } from "luxon";
import { useActionData, useLoaderData, useNavigation } from "react-router";
import { useZorm } from "react-zorm";
import type { ZodObject, ZodString } from "zod";
import { updateDynamicTitleAtom } from "~/atoms/dynamic-title-atom";
import { useBookingSettings } from "~/hooks/use-booking-settings";
import { useBookingStatusHelpers } from "~/hooks/use-booking-status";
import { useCanArchiveAssets } from "~/hooks/use-can-archive-assets";
import { useCanTakeAssetsOutOfService } from "~/hooks/use-can-take-assets-out-of-service";
import { useDiscardRemount } from "~/hooks/use-discard-remount";
import { useFormatPrefs } from "~/hooks/use-format-prefs";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { useRerenderAt } from "~/hooks/use-rerender-at";
import {
  useReservationIsRequest,
  useReservationWordedAsRequest,
} from "~/hooks/use-reservation-is-request";
import { useRoleAccess } from "~/hooks/use-role-access";
import { useTrackedFormRef } from "~/hooks/use-unsaved-changes";
import { useWorkingHours } from "~/hooks/use-working-hours";
import { isReservationExpired } from "~/modules/booking/helpers";
import { hasItemsToCheckOut as bookingHasItemsToCheckOut } from "~/modules/booking/items-to-check-out";
import { outOfServiceBookingReason } from "~/modules/booking/unavailable-assets";
import type { UnavailableAssetRow } from "~/modules/booking/unavailable-assets";
import type {
  BookingPageActionData,
  BookingPageLoaderData,
} from "~/routes/_layout+/bookings.$bookingId.overview";
import { getOutstandingModelRequests } from "~/utils/booking-model-requests";
import {
  bookingCustodianIsSelf,
  isBookingPendingApproval,
  isBookingApprovalEnabled,
} from "~/utils/bookings";
import { DATE_TIME_FORMAT } from "~/utils/constants";
import { toIsoDateTimeToUserTimezone } from "~/utils/date-fns";
import { isFormProcessing } from "~/utils/form";
import { getValidationErrors } from "~/utils/http";
import { userCanViewSpecificCustody } from "~/utils/permissions/custody-and-bookings-permissions.validator.client";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { isExplicitScanRequired } from "~/utils/permissions/role-access";
import { tw } from "~/utils/tw";
import { Form } from "../../custom-form";
import { CustodianField } from "./fields/custodian";
import { DatesFields } from "./fields/dates";
import { DescriptionField } from "./fields/description";
import { NameField } from "./fields/name";
import TagField from "./fields/tag-field";
import { AbsolutePositionedHeaderActions } from "../../layout/header/absolute-positioned-header-actions";
import { Button } from "../../shared/button";
import When from "../../when/when";
import { ActionsDropdown } from "../actions-dropdown";
import ApproveBookingDialog from "../approval/approve-booking-dialog";
import { canActOnBooking } from "../booking-actions";
import BookingProcessSidebar from "../booking-process-sidebar";
import CheckinDropdown from "../checkin-dropdown";
import CheckoutDropdown from "../checkout-dropdown";
import type { BookingFormSchemaType } from "./forms-schema";
import { EXPIRED_CHECKOUT_NEW_TO_FIELD } from "../checkout-dialog";
import {
  BookingFormSchema,
  getReserveStartBlockedReason,
  getReserveStartBoundary,
} from "./forms-schema";
import { UnsavedChangesGuard } from "../../forms/unsaved-changes-bar";

/**
 * How many blocking assets the Reserve tooltip names before it stops.
 *
 * A hover card that runs off the screen answers nothing. Naming a few is
 * enough to find the setting: it lives on the asset, and the operator who
 * clears one will clear the rest the same way.
 */
const MAX_NAMED_UNAVAILABLE_ASSETS = 5;

/**
 * The body of the Reserve button's tooltip when unavailable assets block it.
 *
 * Renders the shared refusal sentence, then the assets it refuses over and the
 * kit each sits in. Without the names an operator has to open every kit on the
 * booking to find a flag that is invisible on the row itself, because a
 * not-bookable asset still reads as AVAILABLE.
 */
export function UnavailableAssetsReason({
  assets,
}: {
  assets: UnavailableAssetRow[];
}) {
  const named = assets.slice(0, MAX_NAMED_UNAVAILABLE_ASSETS);
  const remaining = assets.length - named.length;

  return (
    <>
      {BOOKING_RESERVE_BLOCKED_LABELS.UNAVAILABLE_ASSETS}
      {named.length > 0 ? (
        <ul className="mt-2 list-disc pl-4">
          {named.map((asset) => (
            <li key={asset.id}>
              {asset.title}
              {asset.kitName ? (
                <span className="text-gray-500"> in kit {asset.kitName}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {remaining > 0 ? (
        <div className="mt-1 text-gray-500">and {remaining} more</div>
      ) : null}
    </>
  );
}

type BookingFlags = {
  hasAssets: boolean;
  /**
   * The booking holds at least one outstanding `BookingModelRequest` row.
   * Together with `hasAssets`, this lets the Reserve button accept bookings
   * that only hold model-level reservations.
   */
  hasModelRequests?: boolean;
  hasUnavailableAssets: boolean;
  /** The booking holds an archived asset; reserve and check-out refuse it. */
  hasArchivedAssets?: boolean;
  /**
   * The booking still has an out-of-service asset to send out, kit members
   * included; reserve and check-out refuse it.
   */
  hasOutOfServiceAssets: boolean;
  hasCheckedOutAssets: boolean;
  hasAlreadyBookedAssets: boolean;
  hasAssetsInCustody: boolean;
  /** A kit on the booking has a custodian, so the booking cannot check out. */
  hasKitsInCustody?: boolean;
};

type BookingFormData = {
  booking: {
    id: string;
    name: string;
    custodianRef: string; // This is a stringified value for custodianRef. It can be either a team member id or a user id
    bookingFlags: BookingFlags;
    /**
     * The assets `bookingFlags.hasUnavailableAssets` refuses over, so the
     * disabled Reserve button can say which ones rather than only that some
     * exist. Empty whenever that flag is false.
     */
    unavailableAssets: UnavailableAssetRow[];
    /**
     * The archived assets `bookingFlags.hasArchivedAssets` refuses over, named
     * on the disabled Reserve and Check out buttons. Optional for callers
     * outside the booking page, which never carry an archived asset.
     */
    archivedAssets?: UnavailableAssetRow[];
    /**
     * The out-of-service assets `bookingFlags.hasOutOfServiceAssets` refuses
     * over, each with the kit it sits in, named on the disabled Reserve and
     * Check out buttons.
     */
    outOfServiceAssets: UnavailableAssetRow[];
    description: string | null;
    status: BookingStatus;
    tags: Pick<Tag, "id" | "name">[];
  };

  /**
   * In case if the form is rendered outside of /edit or /new booking,
   * then we can pass `action` to submit form
   */
  action?: string;
};

/**
 * Booking action intents that persist the form's name, description, tags and
 * dates. Check-out, check-in and the other overview actions submit this form
 * too but do not save those fields, so they leave the form dirty.
 */
const BOOKING_SAVE_INTENTS = ["save", "reserve"] as const;

/**
 * Edit form on the booking overview, with the unsaved-changes bar.
 *
 * Discard remounts the inner form (see `useDiscardRemount`), which resets
 * the dates, custodian, tags and editor back to the loaded booking.
 *
 * @param props - The booking to edit and an optional form action
 */
export function EditBookingForm(props: BookingFormData) {
  const { key, discard } = useDiscardRemount();
  return <EditBookingFormInner key={key} {...props} onDiscard={discard} />;
}

// react-doctor:no-giant-component — deferred for follow-up refactor
function EditBookingFormInner({
  booking,
  action,
  onDiscard,
}: BookingFormData & {
  /** Resets the form to the loaded values (remounts it). */
  onDiscard: () => void;
}) {
  const navigation = useNavigation();
  const {
    id,
    name,
    custodianRef,
    bookingFlags,
    unavailableAssets,
    archivedAssets,
    outOfServiceAssets,
    description,
    status,
    tags,
  } = booking;
  const canReinstateAssets = useCanArchiveAssets();
  /** Why Reserve and Check out are off while an archived asset is on board. */
  const archivedAssetsReason = bookingFlags?.hasArchivedAssets
    ? archivedAssetsRefusal({
        titles: (archivedAssets ?? []).map((asset) => asset.title),
        fix: "remove-from-booking",
        canReinstate: canReinstateAssets,
      })
    : null;
  const canPutBackAssets = useCanTakeAssetsOutOfService();
  /**
   * Why Reserve, Check out and Check out remaining are off while an
   * out-of-service asset is still to go out. Named per asset, and per kit for
   * a kit member, in the words the server refuses with.
   */
  const outOfServiceReasonFor = (action: "reserve" | "checkout") =>
    bookingFlags?.hasOutOfServiceAssets
      ? outOfServiceBookingReason({
          assets: outOfServiceAssets,
          action,
          canPutBack: canPutBackAssets,
        })
      : null;
  const reserveOutOfServiceReason = outOfServiceReasonFor("reserve");
  const checkoutOutOfServiceReason = outOfServiceReasonFor("checkout");

  const bookingStatus = useBookingStatusHelpers(status);
  const {
    teamMembers,
    teamMembersForForm,
    userId,
    currentOrganization,
    booking: loaderBooking,
    lifecycleProgress,
    remainingToCheckOutByAsset,
    checkoutSourceQuestions,
    requestVersion,
  } = useLoaderData<BookingPageLoaderData>();

  /**
   * Reserved model units no asset has been assigned to yet. A RESERVED booking
   * with any routes "Check Out" through the fulfil-and-checkout scanner, which
   * lists what is still to pull and confirms the unassigned units before the
   * booking goes out without them. Derived inline from `booking.modelRequests`
   * (already loaded via `BOOKING_WITH_ASSETS_INCLUDE`) to avoid a new loader
   * field.
   */
  const outstandingModelRequestCount = getOutstandingModelRequests(
    loaderBooking.modelRequests
  ).length;

  // Progressive checkout is only offered while something is still to go out:
  // an item that has not left at all, or a pool with units left after a
  // partial check-out. Once everything is out, hide the check-out actions.
  const hasItemsToCheckOut = bookingHasItemsToCheckOut({
    bookedCount: lifecycleProgress?.bookedCount ?? 0,
    bookingAssets: loaderBooking.bookingAssets,
    remainingToCheckOutByAsset,
  });

  /**
   * Approval: while a reservation request is pending, the checkout controls
   * are replaced: approvers get an Approve button (approving is the next
   * logical step, and the server refuses checkout anyway), and Base /
   * Self-service custodians see only the "Pending approval" badge in the
   * header. Derived client-side from the same helper the server guard uses.
   */
  const bookingSettings = useBookingSettings();
  const isPendingApprovalRequired = isBookingApprovalEnabled(bookingSettings);
  const isPendingApproval = isBookingPendingApproval({
    status,
    approvedAt: loaderBooking.approvedAt ?? null,
    requireBookingApproval: isPendingApprovalRequired,
  });

  const isProcessing = isFormProcessing(navigation.state);
  // TIMEZONE FIX: seed the datetime-local inputs with the wall-clock in the
  // user's RESOLVED timezone preference (the same one date DISPLAY uses), so
  // the edit form shows the same wall-clock the display shows. Seeding from
  // the raw stored UTC instant via `dateForDateTimeInputValue` (browser/runtime
  // zone) produced a different wall-clock whenever the browser zone differed
  // from the pref zone.
  const prefs = useFormatPrefs();
  const incomingStartDate = toIsoDateTimeToUserTimezone(
    loaderBooking.from,
    prefs.timeZone
  ).slice(0, 16);
  const incomingEndDate = toIsoDateTimeToUserTimezone(
    loaderBooking.to,
    prefs.timeZone
  ).slice(0, 16);

  const [startDate, setStartDate] = useState(incomingStartDate);
  const [endDate, setEndDate] = useState(incomingEndDate);

  // TIMEZONE FIX: `startDate` / `endDate` are naive wall-clock strings in the
  // user's RESOLVED pref zone (see the seed above). Parse them back to absolute
  // instants using that SAME zone (not the browser zone) before handing Date
  // objects to the check-in/out dialogs — `new Date(str)` would parse the
  // wall-clock in the browser zone and yield the wrong instant when the two
  // differ. `DATE_TIME_FORMAT` matches the `.slice(0, 16)` wall-clock shape.
  const startDateAsDate = DateTime.fromFormat(startDate, DATE_TIME_FORMAT, {
    zone: prefs.timeZone,
  }).toJSDate();
  const endDateAsDate = DateTime.fromFormat(endDate, DATE_TIME_FORMAT, {
    zone: prefs.timeZone,
  }).toJSDate();

  const [, updateName] = useAtom(updateDynamicTitleAtom);

  // Fetch working hours for validation
  const workingHoursData = useWorkingHours();
  const { workingHours, isLoading: isLoadingWorkingHours } = workingHoursData;

  const disabled = isProcessing || bookingStatus?.isArchived;

  const inputFieldIsDisabled =
    disabled ||
    Boolean(
      bookingStatus?.isReserved ||
        bookingStatus?.isOngoing ||
        bookingStatus?.isCompleted ||
        bookingStatus?.isOverdue ||
        bookingStatus?.isCancelled
    );

  const roles = useOrganizationRoles();
  const roleAccess = useRoleAccess();
  const reservationIsRequest = useReservationIsRequest();
  const reserveWordedAsRequest = useReservationWordedAsRequest();

  /**
   * Why the start date blocks Reserve, read from the date the form would
   * submit, so moving the start later re-enables the button before saving.
   * The page re-renders at the next boundary, so a page left open disables
   * Reserve when the start passes rather than on the next click.
   */
  const startTiming = {
    startDate: startDateAsDate,
    bufferStartTime: bookingSettings.bufferStartTime,
    bypassTimeLimits: roleAccess.policy.bookings.bypassTimeLimits,
  };
  const startBlockedReason = bookingStatus?.isDraft
    ? getReserveStartBlockedReason(startTiming)
    : null;
  useRerenderAt(
    bookingStatus?.isDraft ? getReserveStartBoundary(startTiming) : null
  );

  const zo = useZorm(
    "NewQuestionWizardScreen",
    BookingFormSchema({
      // TIMEZONE FIX: client-side date validation uses the RESOLVED pref zone
      // (matches display + the server parse), not the browser hint.
      prefs,
      action: "save", // NOTE: in the front-end the action save basically handles the schema for reserve which is the same, the full schema
      status,
      workingHours: workingHours,
      bookingSettings,
      bypassTimeLimits: roleAccess.policy.bookings.bypassTimeLimits,
    })
  );

  /** Track the form DOM element via state so portalContainer is always
   * resolved when the user opens check-in/check-out dialogs. Using zo.form
   * (which reads a ref) can return null on the first render cycle. */
  const [formElement, setFormElement] = useState<HTMLFormElement | null>(null);
  /** The header Save button; the unsaved-changes bar submits through it. */
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const onFormNode = useCallback(
    (node: HTMLFormElement | null) => {
      zo.ref(node);
      setFormElement(node);
    },
    [zo]
  );
  /** The same element as a ref, for the unsaved-changes tracking. */
  const { formRef: formElementRef, setFormRef: formRef } =
    useTrackedFormRef(onFormNode);

  const actionData = useActionData<BookingPageActionData>();
  /** This handles server side errors in case client side validation fails */
  const validationErrors = getValidationErrors<BookingFormSchemaType>(
    actionData?.error
  );
  /**
   * The end date picked in the expired-reservation check-out prompt, refused
   * by the server. The prompt closes on submit, so its error is shown beside
   * the booking dates and named after the prompt's field, never under the
   * form's own End Date.
   */
  const expiredCheckoutNewToError = getValidationErrors<
    ZodObject<{ [EXPIRED_CHECKOUT_NEW_TO_FIELD]: ZodString }>
  >(actionData?.error)?.[EXPIRED_CHECKOUT_NEW_TO_FIELD]?.message;

  const canCheckInBooking = userHasPermission({
    roles,
    entity: PermissionEntity.booking,
    action: PermissionAction.checkin,
  });
  // Who may approve a pending reservation request. Resolved through the same
  // shared permissions package the server uses, so the button and the
  // `approve-booking` intent can never disagree about who gets to decide.
  const canApproveBooking = userHasPermission({
    roles,
    entity: PermissionEntity.booking,
    action: PermissionAction.approve,
  });
  const canCheckOutBooking = userHasPermission({
    roles,
    entity: PermissionEntity.booking,
    action: PermissionAction.checkout,
  });

  /** This is used when we have selfSErvice or Base as we are setting the default */
  // Use teamMembersForForm for BASE/SELF_SERVICE users to ensure their team member is always available
  const teamMembersToUse = teamMembersForForm || teamMembers;
  const defaultTeamMember = teamMembersToUse?.find(
    (m) => m.userId === custodianRef || m.id === custodianRef
  );

  const userCanSeeCustodian = userCanViewSpecificCustody({
    roles,
    custodianUserId: defaultTeamMember?.user?.id,
    organization: currentOrganization,
    currentUserId: userId,
  });

  /**
   * Sync the editable `startDate` / `endDate` state with the incoming loader
   * props when they change. React Router reuses this component instance across
   * a client-side navigation between two bookings (same route, different
   * param), so `useState` keeps the previously-rendered booking's dates unless
   * we mirror the new props here. Without the `startDate` sync, the duplicate →
   * redirect flow showed the SOURCE booking's start date until a full refresh.
   *
   * Uses the "store prior prop in ref + update during render" pattern (the
   * React-recommended replacement for prop-sync effects), which satisfies
   * `no-effect-event-handler` while preserving the original behaviour.
   */
  const lastIncomingStartDateRef = useRef(incomingStartDate);
  if (
    incomingStartDate &&
    incomingStartDate !== lastIncomingStartDateRef.current
  ) {
    lastIncomingStartDateRef.current = incomingStartDate;
    setStartDate(incomingStartDate);
  }

  const lastIncomingEndDateRef = useRef(incomingEndDate);
  if (incomingEndDate && incomingEndDate !== lastIncomingEndDateRef.current) {
    lastIncomingEndDateRef.current = incomingEndDate;
    setEndDate(incomingEndDate);
  }

  /**
   * Whether the user can see the booking actions:
   * - Members who write every booking always see them.
   * - Everyone else only on a booking they hold, through either of the
   *   loader booking's custody links (the same ones the Actions menu reads).
   * This also decides whether the name and description fields are disabled.
   */
  const canSeeActions = canActOnBooking({
    booking: {
      custodianUserId: loaderBooking.custodianUserId,
      custodianTeamMemberUserId:
        loaderBooking.custodianTeamMember?.userId ?? null,
    },
    userId,
    access: roleAccess,
  });

  /**
   * Saving a draft keeps it a draft, so both Save buttons say so: a plain
   * "Save" reads as done, and the booking is not requested until Reserve.
   */
  const saveLabel = bookingStatus?.isDraft ? "Save draft" : "Save";

  /** The header Save button exists only while the booking can be edited. */
  const isEditable =
    canSeeActions &&
    !(
      bookingStatus?.isCompleted ||
      bookingStatus?.isCancelled ||
      bookingStatus?.isArchived
    );

  return (
    <Form
      ref={formRef}
      method="post"
      action={action}
      className="edit-booking-form"
      id="edit-booking-form"
    >
      {isEditable ? (
        <UnsavedChangesGuard
          formRef={formElementRef}
          actionData={actionData}
          saveIntents={BOOKING_SAVE_INTENTS}
          onDiscard={onDiscard}
          // why: the action routes on `intent`, so the bar submits through
          // the header Save button to send intent=save
          getSubmitter={() => saveButtonRef.current}
          // why: mirrors the header Save, which waits for working hours
          saveDisabled={isLoadingWorkingHours}
          saveLabel={saveLabel}
        />
      ) : null}
      {/* Render the actions on top only when the form is in edit mode */}
      {canSeeActions ? (
        <AbsolutePositionedHeaderActions>
          <div className="flex flex-1 items-center justify-between gap-2">
            <When truthy={reservationIsRequest}>
              <BookingProcessSidebar />
            </When>

            {/* When the booking is Completed, there are no actions available for BASE role so we don't render it */}
            <ActionsDropdown />
          </div>
          <div className="flex items-center justify-between gap-2">
            {/*  We show the button in all cases, unless the booking is in a final state */}
            {!(
              bookingStatus?.isCompleted ||
              bookingStatus?.isCancelled ||
              bookingStatus?.isArchived
            ) ? (
              <>
                <input
                  type="hidden"
                  name="nameChangeOnly"
                  value={bookingStatus?.isDraft ? "no" : "yes"}
                  key={id}
                />
                <input type="hidden" name="intent" value="save" />
                {/* 
                  Keep a default intent in the form so implicit submits (Enter key / Mobile Safari without a submitter)
                  still include an intent. When a submit button has its own name/value, the browser appends that entry
                  after the hidden input, and our server-side form parser keeps the last value, so explicit clicks
                  (e.g. Reserve) override this default without any client-side JS.
                */}
                <Button
                  ref={saveButtonRef}
                  type="submit"
                  disabled={disabled || isLoadingWorkingHours}
                  variant="secondary"
                  name="intent"
                  value="save"
                  className="grow"
                  size="sm"
                >
                  {saveLabel}
                </Button>
              </>
            ) : null}

            {/* When booking is draft, we show the reserve button */}
            {bookingStatus?.isDraft ? (
              <Button
                disabled={
                  disabled ||
                  isLoadingWorkingHours ||
                  (!bookingFlags?.hasAssets &&
                    !bookingFlags?.hasModelRequests) ||
                  bookingFlags?.hasAlreadyBookedAssets ||
                  bookingFlags?.hasUnavailableAssets ||
                  archivedAssetsReason ||
                  reserveOutOfServiceReason ||
                  startBlockedReason
                    ? {
                        // Wording lives in @shelf/labels so the tooltip, the
                        // mobile route's 400, the in-transaction guard and the
                        // companion's inline note all state each rule the same
                        // way.
                        reason: archivedAssetsReason ? (
                          archivedAssetsReason
                        ) : reserveOutOfServiceReason ? (
                          reserveOutOfServiceReason
                        ) : bookingFlags?.hasUnavailableAssets ? (
                          <UnavailableAssetsReason
                            assets={unavailableAssets ?? []}
                          />
                        ) : bookingFlags?.hasAlreadyBookedAssets ? (
                          BOOKING_RESERVE_BLOCKED_LABELS.ALREADY_BOOKED
                        ) : startBlockedReason ? (
                          startBlockedReason
                        ) : isProcessing ||
                          isLoadingWorkingHours ? undefined : (
                          BOOKING_RESERVE_BLOCKED_LABELS.NOTHING_TO_RESERVE
                        ),
                      }
                    : false
                }
                type="submit"
                name="intent"
                value="reserve"
                className="grow whitespace-nowrap"
                size="sm"
              >
                {/* When the workspace requires approval, a Self-service
                    user's Reserve is a REQUEST too, so the button must say so,
                    or the pending state that follows reads as a failure. */}
                {reserveWordedAsRequest ? "Request reservation" : "Reserve"}
              </Button>
            ) : null}

            {/*
              Check-out control. Collapses the full "Check Out" flow (RESERVED
              only) and the progressive "Scan to check out" flow
              (RESERVED/ONGOING/OVERDUE with still-Booked items) into a single
              dropdown — mirroring the check-in dropdown for a consistent header.
              CheckoutDropdown renders a single button when only one option
              applies, and only "Scan to check out" when the workspace requires
              explicit check-out for the viewer's role.

              A RESERVED booking with unassigned model units routes through the
              fulfil-and-checkout scanner instead, which lists what is still to
              pull. Once the booking is underway, its remaining items go out
              through the dropdown's "Scan to check out", like any other
              booking; unassigned units stay open for "Scan to assign".
            */}
            {/* An ended request is refused by the server, so it gets no Approve. */}
            <When
              truthy={
                isPendingApproval &&
                canApproveBooking &&
                !isReservationExpired(status, loaderBooking.to)
              }
            >
              <ApproveBookingDialog
                booking={{
                  name: name ?? "",
                  status,
                  requestVersion,
                }}
              />
            </When>

            <When
              truthy={
                (bookingStatus?.isReserved ||
                  ((bookingStatus?.isOngoing || bookingStatus?.isOverdue) &&
                    hasItemsToCheckOut)) &&
                canCheckOutBooking &&
                // A pending request is approved first (Approve above), never
                // checked out: approving and checking out are two steps.
                !isPendingApproval
              }
            >
              {(() => {
                const requireExplicitCheckout = isExplicitScanRequired({
                  access: roleAccess,
                  settings: bookingSettings,
                  direction: "checkout",
                });
                /**
                 * Whether a check-out control is off, and why, given the
                 * out-of-service reason that applies to what it sends out.
                 */
                const checkoutDisabledFor = (
                  outOfServiceReason: string | null
                ) =>
                  disabled ||
                  isLoadingWorkingHours ||
                  archivedAssetsReason ||
                  outOfServiceReason ||
                  bookingFlags?.hasUnavailableAssets ||
                  bookingFlags?.hasAlreadyBookedAssets ||
                  bookingFlags?.hasCheckedOutAssets ||
                  bookingFlags?.hasAssetsInCustody ||
                  bookingFlags?.hasKitsInCustody
                    ? {
                        reason: archivedAssetsReason
                          ? archivedAssetsReason
                          : outOfServiceReason
                          ? outOfServiceReason
                          : bookingFlags?.hasAssetsInCustody
                          ? "Some assets in this booking are currently in custody. You need to resolve that before you can check-out"
                          : bookingFlags?.hasKitsInCustody
                          ? "Some kits in this booking are currently in custody. Release their custody before you can check-out"
                          : bookingFlags?.hasAlreadyBookedAssets
                          ? "Your booking has assets that are already booked for the desired period. You need to resolve that before you can check-out"
                          : isProcessing || isLoadingWorkingHours
                          ? undefined
                          : "Some assets in this booking are not Available because they're part of an Ongoing or Overdue booking",
                      }
                    : false;
                const checkoutDisabled = checkoutDisabledFor(
                  checkoutOutOfServiceReason
                );

                // A reserved booking's first check-out goes through the fulfil
                // scanner while model units are unassigned, so the operator
                // sees what is still to pull before it leaves.
                if (
                  outstandingModelRequestCount > 0 &&
                  bookingStatus?.isReserved
                ) {
                  return (
                    <Button
                      to="fulfil-and-checkout"
                      // Under the explicit check-out rule the scanner sends
                      // out only what is scanned, and the server refuses only
                      // a scanned out-of-service unit, so the rest can still
                      // go. Without the rule it sends the whole booking,
                      // which the server refuses.
                      disabled={checkoutDisabledFor(
                        requireExplicitCheckout
                          ? null
                          : checkoutOutOfServiceReason
                      )}
                      className="grow"
                      size="sm"
                    >
                      Check Out
                    </Button>
                  );
                }

                return (
                  <CheckoutDropdown
                    portalContainer={formElement || undefined}
                    formId="edit-booking-form"
                    sourceQuestions={checkoutSourceQuestions}
                    booking={{
                      id,
                      name: name!,
                      from: startDateAsDate,
                      // For the expired-reservation prompt: a RESERVED
                      // booking whose end has passed is asked for a new end
                      // date or an explicit "as overdue". The stored end, not
                      // the editable field: the server judges expiry on the
                      // saved row, and an unsaved edit must not flip the
                      // prompt.
                      status,
                      to: loaderBooking.to,
                    }}
                    disabled={disabled}
                    // The full check-out from the header is the one path
                    // that can give an expired reservation a new window.
                    allowNewEndDate
                    canFullCheckOut={!!bookingStatus?.isReserved}
                    canCheckOutRemaining={
                      !!(
                        (bookingStatus?.isOngoing ||
                          bookingStatus?.isOverdue) &&
                        hasItemsToCheckOut
                      )
                    }
                    canScanCheckOut={
                      !!(
                        (bookingStatus?.isReserved ||
                          bookingStatus?.isOngoing ||
                          bookingStatus?.isOverdue) &&
                        hasItemsToCheckOut
                      )
                    }
                    checkOutDisabled={checkoutDisabled}
                    // "Check out remaining" sends every item still to go,
                    // so the server refuses it while one of them is out of
                    // service. "Scan to check out" stays open for the rest.
                    checkOutRemainingDisabled={
                      checkoutOutOfServiceReason
                        ? { reason: checkoutOutOfServiceReason }
                        : undefined
                    }
                    requireExplicitCheckout={requireExplicitCheckout}
                  />
                );
              })()}
            </When>

            <When
              truthy={
                (bookingStatus?.isOngoing || bookingStatus?.isOverdue) &&
                canCheckInBooking
              }
            >
              <CheckinDropdown
                portalContainer={formElement || undefined}
                formId="edit-booking-form"
                booking={{
                  id,
                  name: name!,
                  to: endDateAsDate,
                  from: startDateAsDate,
                }}
                disabled={disabled || isLoadingWorkingHours}
                requireExplicitCheckin={isExplicitScanRequired({
                  access: roleAccess,
                  settings: bookingSettings,
                  direction: "checkin",
                })}
              />
            </When>
          </div>
        </AbsolutePositionedHeaderActions>
      ) : null}
      <div className="mb-4">
        <div className="m-0 flex w-full flex-col gap-3">
          {id ? (
            <input type="hidden" name="id" defaultValue={id} key={id} />
          ) : null}
          <h3>Booking details</h3>
          <div
            className={tw(
              "flex flex-col gap-3 lg:flex-row",
              "[&_.form-row-children-wrapper]:w-full"
            )}
          >
            <div className="w-full lg:w-2/5">
              <div>
                <NameField
                  key={id}
                  focusOnMount={false}
                  name={name || undefined}
                  fieldName={zo.fields.name()}
                  disabled={
                    disabled ||
                    isLoadingWorkingHours ||
                    bookingStatus?.isCompleted ||
                    bookingStatus?.isCancelled ||
                    bookingStatus?.isArchived ||
                    !canSeeActions
                  }
                  error={
                    validationErrors?.name?.message || zo.errors.name()?.message
                  }
                  onChange={updateName}
                />
              </div>
              <div className="mt-[10px]">
                <DatesFields
                  key={`${id}-dates`}
                  startDate={startDate}
                  startDateName={zo.fields.startDate()}
                  startDateError={
                    validationErrors?.startDate?.message ||
                    zo.errors.startDate()?.message
                  }
                  setStartDate={setStartDate}
                  endDate={endDate}
                  endDateName={zo.fields.endDate()}
                  endDateError={
                    validationErrors?.endDate?.message ||
                    zo.errors.endDate()?.message
                  }
                  setEndDate={setEndDate}
                  disabled={inputFieldIsDisabled}
                  workingHoursData={workingHoursData}
                />
                {expiredCheckoutNewToError ? (
                  <p role="alert" className="mt-2 text-sm text-error-500">
                    New end date for the check-out: {expiredCheckoutNewToError}
                  </p>
                ) : null}
              </div>
              <div className="mt-[10px]">
                <CustodianField
                  key={`${id}-custodian`}
                  defaultTeamMember={defaultTeamMember}
                  disabled={
                    disabled ||
                    isLoadingWorkingHours ||
                    bookingCustodianIsSelf(roleAccess) ||
                    inputFieldIsDisabled
                  }
                  userCanSeeCustodian={userCanSeeCustodian}
                  error={
                    validationErrors?.custodian?.message ||
                    zo.errors.custodian()?.message
                  }
                />
              </div>
            </div>
            <div className="w-full lg:w-3/5">
              <div
                className={tw(
                  "m-0 flex h-full flex-col",
                  "[&_.input-wrapper]:h-full [&_label]:h-full [&_textarea]:size-full"
                )}
              >
                <TagField
                  key={`${id}-tags`}
                  disabled={
                    disabled ||
                    isLoadingWorkingHours ||
                    bookingStatus?.isCompleted ||
                    bookingStatus?.isCancelled ||
                    bookingStatus?.isArchived ||
                    !canSeeActions
                  }
                  existingTags={tags}
                  className="mb-2.5"
                  required={bookingSettings.tagsRequired}
                  error={
                    validationErrors?.tags?.message || zo.errors.tags()?.message
                  }
                />

                <DescriptionField
                  key={`${id}-description`}
                  description={description || undefined}
                  fieldName={zo.fields.description()}
                  disabled={
                    disabled ||
                    isLoadingWorkingHours ||
                    bookingStatus?.isCompleted ||
                    bookingStatus?.isCancelled ||
                    bookingStatus?.isArchived ||
                    !canSeeActions
                  }
                  error={
                    validationErrors?.description?.message ||
                    zo.errors.description()?.message
                  }
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </Form>
  );
}
