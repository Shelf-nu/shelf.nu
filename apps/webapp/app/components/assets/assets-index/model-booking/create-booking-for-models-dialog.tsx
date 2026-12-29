/**
 * Create-booking dialog for the asset index's model view.
 *
 * Takes the models selected on the model view, asks how many units of each to
 * reserve, and creates a booking holding those reservations. The booking's own
 * fields — name, dates, custodian, tags, description — mirror the asset
 * index's create-booking dialog, so the two paths validate identically.
 *
 * **Nothing concrete is booked.** Each row becomes a `BookingModelRequest`: a
 * promise of N units of a model, fulfilled later by scanning or assigning
 * actual assets.
 *
 * Each row states how many units are free once both dates are set, and says
 * nothing before that. The window is chosen in this same form, and availability
 * measured without one counts every active booking as competing: a worst-case
 * figure rather than a neutral one, and a confident wrong answer if it were
 * shown as "available".
 *
 * The figure is a HINT and never a gate. It is read outside the reservation
 * transaction and can be stale by the time the booking is created, so the
 * transaction stays the only guard: it refuses the whole batch if any model's
 * pool is short.
 *
 * Selection handling is the shared `BulkUpdateDialogContent` default: no
 * `skipCloseOnSuccess`, no `keepSelectionOnSuccess`. The asset index's
 * add-to-existing dialog takes both to keep an "add more" success panel alive;
 * this dialog has no such panel, and the two props are independent — taking
 * one without the other leaves a dialog that cannot finish.
 *
 * @see {@link file://./model-quantity-rows.tsx} — the per-model quantity list
 * @see {@link file://./../../../../routes/api+/bookings.create-for-models.ts} — the endpoint this posts to
 * @see {@link file://./../../../../routes/api+/asset-models.availability.ts} the hint data
 */
import { Fragment, useMemo, useReducer, useRef, useState } from "react";
import { useAtomValue } from "jotai";
import { useLoaderData } from "react-router";
import { useZorm } from "react-zorm";
import { bulkDialogAtom } from "~/atoms/bulk-update-dialog";
import { selectedBulkItemsAtom } from "~/atoms/list";
import { CustodianField } from "~/components/booking/forms/fields/custodian";
import { DatesFields } from "~/components/booking/forms/fields/dates";
import { DescriptionField } from "~/components/booking/forms/fields/description";
import { NameField } from "~/components/booking/forms/fields/name";
import type { BookingFormSchemaType } from "~/components/booking/forms/forms-schema";
import { BookingFormSchema } from "~/components/booking/forms/forms-schema";
import { BulkUpdateDialogContent } from "~/components/bulk-update-dialog/bulk-update-dialog";
import { Button } from "~/components/shared/button";
import { Card } from "~/components/shared/card";
import { TagsAutocomplete } from "~/components/tag/tags-autocomplete";
import useApiQuery from "~/hooks/use-api-query";
import { useBookingSettings } from "~/hooks/use-booking-settings";
import { useFormatPrefs } from "~/hooks/use-format-prefs";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { useRoleAccess } from "~/hooks/use-role-access";
import { useUserData } from "~/hooks/use-user-data";
import { useWorkingHours } from "~/hooks/use-working-hours";
import type { CreateBookingForModelsSchema } from "~/modules/asset-model/model-reservations-schema";
import { getBookingDefaultStartEndTimes } from "~/modules/working-hours/utils";
import type { AssetIndexLoaderData } from "~/routes/_layout+/assets._index";
import type { AssetModelWindowAvailabilityResponse } from "~/routes/api+/asset-models.availability";
import type { BookingModelAvailabilityRow } from "~/routes/api+/bookings.$bookingId.model-availability";
import { bookingCustodianIsSelf } from "~/utils/bookings";
import { getValidationErrors } from "~/utils/http";
import { userCanViewSpecificCustody } from "~/utils/permissions/custody-and-bookings-permissions.validator.client";
import type { ModelQuantityRow } from "./model-quantity-rows";
import { ModelQuantityRows } from "./model-quantity-rows";

/** Units a freshly selected model reserves until the user says otherwise. */
const DEFAULT_QUANTITY = 1;

/**
 * A row of the model view as the bulk selection carries it.
 *
 * Selected items are typed `{ id: string; [key: string]: any }`, so reading
 * fields off them inline types every access as `any` and a renamed loader
 * field would go unnoticed. Naming the shape here is what gives the compiler
 * something to check.
 *
 * `assetModelId` is nullable because the model view also renders a synthetic
 * "No model" bucket, and the select-all marker carries no model at all.
 */
type SelectedModelItem = {
  id: string;
  assetModelId?: string | null;
  name?: string | null;
};

/**
 * What `/api/asset-models/availability` answers with, as this dialog reads it.
 *
 * The success fields are optional because the same endpoint answers a refusal
 * with `error` alone. Built from the route's own exported type so a renamed
 * field is a build error here rather than a hint that silently stops rendering.
 */
type AvailabilityQueryData = Partial<AssetModelWindowAvailabilityResponse> & {
  error: { message: string } | null;
};

/** The dialog's local state: what to reserve, and what the user dropped. */
type ModelSelectionState = {
  /** Units to reserve, keyed by `assetModelId`. Absent means one. */
  quantities: Record<string, number>;
  /** Models dropped from this dialog without changing the page selection. */
  removedModelIds: string[];
};

/** Transitions of {@link ModelSelectionState}. */
type ModelSelectionAction =
  | { type: "set_quantity"; assetModelId: string; quantity: number }
  | { type: "remove_model"; assetModelId: string }
  | { type: "reset" };

const INITIAL_SELECTION_STATE: ModelSelectionState = {
  quantities: {},
  removedModelIds: [],
};

/**
 * Applies one change to the dialog's model selection.
 *
 * Quantities and removals move together, so they live in one state: a new page
 * selection has to clear both at once, and clearing only one would leave a
 * quantity attached to a model that is no longer on the list.
 *
 * @param state - The current quantities and removals
 * @param action - The change to apply
 * @returns The next state
 */
function modelSelectionReducer(
  state: ModelSelectionState,
  action: ModelSelectionAction
): ModelSelectionState {
  switch (action.type) {
    case "set_quantity":
      return {
        ...state,
        quantities: {
          ...state.quantities,
          [action.assetModelId]: action.quantity,
        },
      };

    case "remove_model":
      return {
        ...state,
        removedModelIds: [...state.removedModelIds, action.assetModelId],
      };

    case "reset":
      // Quantities and removals describe ONE editing session on ONE list, so
      // they are dropped both when the list changes underneath and when the
      // dialog is opened again. Removing a row does not deselect it on the
      // page, so without the reopen case a model dropped here would stay
      // invisibly removed while its checkbox still showed it selected — and
      // the dialog would report nothing to book.
      return INITIAL_SELECTION_STATE;
  }
}

/**
 * The models the user actually selected, as quantity rows.
 *
 * Drops anything without an `assetModelId`: the "No model" bucket, which is
 * not a model and has no units to reserve, and the select-all marker, which is
 * not a row.
 *
 * @param items - The current bulk selection
 * @returns One row per real model, in selection order
 */
function toModelRows(items: SelectedModelItem[]): ModelQuantityRow[] {
  return items
    .filter((item) => Boolean(item.assetModelId))
    .map((item) => ({
      assetModelId: item.assetModelId as string,
      name: item.name ?? "Untitled model",
    }));
}

/**
 * The dialog behind the model view's "Book selection → New booking" entry.
 *
 * @returns The bulk dialog content for the `model-bookings` type
 */
export default function CreateBookingForModelsDialog() {
  const { currentOrganization, teamMembers, teamMembersForForm, tagsData } =
    useLoaderData<AssetIndexLoaderData>();
  const tagsSuggestions = tagsData.tags.map((tag) => ({
    label: tag.name,
    value: tag.id,
  }));

  const selectedItems = useAtomValue(selectedBulkItemsAtom);
  // Memoized so the derived lists below keep a stable identity across renders:
  // the availability read is keyed on the list it asks about, and a fresh array
  // every render would re-issue it on every keystroke elsewhere in the form.
  const selectedModelRows = useMemo(
    () => toModelRows(selectedItems),
    [selectedItems]
  );

  const workingHoursData = useWorkingHours();
  const { workingHours } = workingHoursData;
  const bookingSettings = useBookingSettings();
  const roles = useOrganizationRoles();
  const roleAccess = useRoleAccess();
  /** Roles that may only book for themselves get the picker locked to them. */
  const custodianIsSelf = bookingCustodianIsSelf(roleAccess);
  // Client-side date validation reads the RESOLVED preference zone, the same
  // one the display and the server parse use.
  const prefs = useFormatPrefs();

  const zo = useZorm(
    "CreateBookingForModels",
    BookingFormSchema({
      prefs,
      action: "new",
      workingHours,
      bookingSettings,
      bypassTimeLimits: roleAccess.policy.bookings.bypassTimeLimits,
    })
  );

  const { startDate: defaultStartDate, endDate: defaultEndDate } =
    getBookingDefaultStartEndTimes(
      workingHours,
      bookingSettings.bufferStartTime,
      roleAccess.policy.bookings.bypassTimeLimits,
      prefs
    );
  const [startDate, setStartDate] = useState(defaultStartDate);
  const [endDate, setEndDate] = useState(defaultEndDate);

  const user = useUserData();
  // Members who may only book for themselves get their own team member, which
  // the picker is locked to.
  const teamMembersToUse = teamMembersForForm || teamMembers;
  const defaultTeamMember = custodianIsSelf
    ? teamMembersToUse.find((tm) => tm.userId === user!.id)
    : undefined;

  const userCanSeeCustodian = userCanViewSpecificCustody({
    roles,
    custodianUserId: defaultTeamMember?.userId || null,
    organization: currentOrganization,
    currentUserId: user?.id,
  });

  // Re-sync endDate when the computed default changes (e.g. once working hours
  // or buffer settings load). Mirrors the prop during render via a ref instead
  // of through a useEffect.
  const prevDefaultEndDate = useRef(defaultEndDate);
  if (defaultEndDate && defaultEndDate !== prevDefaultEndDate.current) {
    prevDefaultEndDate.current = defaultEndDate;
    setEndDate(defaultEndDate);
  }

  const [selectionState, dispatch] = useReducer(
    modelSelectionReducer,
    INITIAL_SELECTION_STATE
  );

  // Same ref-during-render mirroring: the quantities and removals belong to
  // one list of models, so they reset when that list changes on the page
  // behind the dialog. Removing a row here does not touch the page selection,
  // so this cannot loop.
  const selectionKey = selectedModelRows
    .map((row) => row.assetModelId)
    .join(",");
  const prevSelectionKey = useRef(selectionKey);
  if (selectionKey !== prevSelectionKey.current) {
    prevSelectionKey.current = selectionKey;
    dispatch({ type: "reset" });
  }

  // This dialog is mounted by the dropdown and stays mounted while closed, so
  // its reducer outlives a close. Each opening therefore starts a fresh batch.
  const isDialogOpen = useAtomValue(bulkDialogAtom)["model-bookings"] === true;
  const prevIsDialogOpen = useRef(isDialogOpen);
  if (isDialogOpen !== prevIsDialogOpen.current) {
    prevIsDialogOpen.current = isDialogOpen;
    if (isDialogOpen) {
      dispatch({ type: "reset" });
    }
  }

  /** The models still on the list, before any availability is known. */
  const visibleRows = useMemo(() => {
    const removedModelIds = new Set(selectionState.removedModelIds);
    return selectedModelRows.filter(
      (row) => !removedModelIds.has(row.assetModelId)
    );
  }, [selectedModelRows, selectionState.removedModelIds]);

  const availabilityParams = useMemo(() => {
    const params = new URLSearchParams();
    // The wall-clock strings the date fields emit, sent as typed. The endpoint
    // reads them in the same preference zone the create action parses them in.
    params.set("from", startDate);
    params.set("to", endDate);
    for (const row of visibleRows) {
      params.append("assetModelId", row.assetModelId);
    }
    return params;
  }, [visibleRows, startDate, endDate]);

  /** Whether the form names a window the endpoint can measure against. */
  const hasWindow = Boolean(startDate) && Boolean(endDate);

  const { data: availabilityData } = useApiQuery<AvailabilityQueryData>({
    api: "/api/asset-models/availability",
    searchParams: availabilityParams,
    // Both dates, because availability read without a window counts every
    // active booking as competing and reports the worst case as if it were the
    // answer. At least one model, because there is nothing to ask about
    // otherwise.
    enabled: isDialogOpen && hasWindow && visibleRows.length > 0,
  });

  /**
   * The hint rows, but only while they describe the dates now in the form.
   *
   * The last answer survives in state while the next request is in flight, so
   * editing a date would otherwise leave figures on screen that were measured
   * against the window the user has already left. The response echoes the
   * `from`/`to` it was asked about precisely so that can be checked; a mismatch
   * leaves every row hintless, which says "not known yet" rather than something
   * untrue.
   */
  const availabilityByModel = useMemo(() => {
    const noAnswer = new Map<string, BookingModelAvailabilityRow>();

    if (!hasWindow) return noAnswer;
    if (availabilityData?.from !== startDate) return noAnswer;
    if (availabilityData?.to !== endDate) return noAnswer;

    return new Map(
      (availabilityData.models ?? []).map((row) => [row.assetModelId, row])
    );
  }, [availabilityData, hasWindow, startDate, endDate]);

  /**
   * The rows as rendered and submitted, carrying the hint fields only for
   * models the endpoint answered for.
   *
   * A model it has no row for keeps both fields undefined, the same state the
   * rows show before a window exists: the quantity alone, with no availability
   * claimed. An absent row means the figure is unknown, not that everything is
   * free.
   */
  const rows: ModelQuantityRow[] = useMemo(
    () =>
      visibleRows.map((row) => {
        const availability = availabilityByModel.get(row.assetModelId);
        return {
          ...row,
          // Always zero from this endpoint: a booking that does not exist yet
          // reserves nothing, so the projected total is what the user typed.
          alreadyReserved: availability?.alreadyReserved,
          available: availability?.available,
          notReturned: availability?.notReturned,
        };
      }),
    [visibleRows, availabilityByModel]
  );

  return (
    <BulkUpdateDialogContent
      ref={zo.ref}
      type="model-bookings"
      // The dialog emits one hidden input per selected item under this name.
      // The route ignores them: rows are removable here, so the authoritative
      // list is the `models[…]` fields rendered below, which reflect what the
      // user is actually looking at.
      arrayFieldId="selectedAssetModelIds"
      title="Create booking"
      description={`Create a new booking reserving units of the selected (${rows.length}) models`}
      actionUrl="/api/bookings/create-for-models"
      className="lg:w-[600px]"
      // No `allowBodyOverflow` despite the TagsAutocomplete below: this dialog
      // scrolls its own content in the `max-h`/`overflow-auto` wrapper, which
      // already clips the suggestion listbox before the dialog body ever could.
    >
      {({ disabled, handleCloseDialog, fetcherError, fetcherData }) => {
        /**
         * Server-side field errors, the fallback for when client validation is
         * bypassed or disagrees with the server.
         *
         * Read under two types because the route parses this one submission
         * with two schemas: the models list first, then the booking's own
         * fields. A refusal therefore names a key from one set or the other.
         */
        const validationErrors = getValidationErrors<BookingFormSchemaType>(
          fetcherData?.error
        );
        const modelValidationErrors = getValidationErrors<
          typeof CreateBookingForModelsSchema
        >(fetcherData?.error);

        /**
         * Every message this form puts next to a field, server error first.
         *
         * Resolved in one place so the generic message at the foot of the form
         * is suppressed only while a field message is genuinely on screen.
         * Keying that on the mere existence of a validation-error object hides
         * any refusal naming a field the form does not render, and a rejected
         * submission with nothing visible reads to the user as an accepted one.
         */
        const fieldErrors = {
          name: validationErrors?.name?.message || zo.errors.name()?.message,
          startDate:
            validationErrors?.startDate?.message ||
            zo.errors.startDate()?.message,
          endDate:
            validationErrors?.endDate?.message || zo.errors.endDate()?.message,
          custodian:
            validationErrors?.custodian?.message ||
            zo.errors.custodian()?.message,
          tags: validationErrors?.tags?.message || zo.errors.tags()?.message,
          description:
            validationErrors?.description?.message ||
            zo.errors.description()?.message,
          // Server only: the booking form's schema does not describe the models
          // list, so nothing in the browser can refuse it.
          models: modelValidationErrors?.models?.message,
        };
        const hasFieldError = Object.values(fieldErrors).some(Boolean);

        return (
          <div className="max-h-[calc(100vh_-_200px)] overflow-auto">
            <Card className="m-0 mb-2">
              <NameField
                name={undefined}
                fieldName={zo.fields.name()}
                error={fieldErrors.name}
                disabled={disabled}
                onChange={() => {}}
              />
            </Card>
            <Card className="m-0 mb-2">
              <DatesFields
                startDate={startDate}
                startDateName={zo.fields.startDate()}
                startDateError={fieldErrors.startDate}
                setStartDate={setStartDate}
                endDate={endDate}
                endDateName={zo.fields.endDate()}
                endDateError={fieldErrors.endDate}
                setEndDate={setEndDate}
                disabled={disabled}
                isNewBooking
                workingHoursData={workingHoursData}
              />
            </Card>
            <Card className="m-0 mb-2">
              <CustodianField
                defaultTeamMember={defaultTeamMember}
                disabled={disabled || custodianIsSelf}
                userCanSeeCustodian={userCanSeeCustodian}
                isNewBooking
                error={fieldErrors.custodian}
              />
            </Card>

            <Card className="m-0 mb-2 overflow-visible">
              <TagsAutocomplete
                existingTags={[]}
                suggestions={tagsSuggestions}
                required={bookingSettings.tagsRequired}
                error={fieldErrors.tags}
              />
            </Card>

            <Card className="m-0 mb-2">
              <DescriptionField
                description={undefined}
                fieldName={zo.fields.description()}
                disabled={disabled}
                error={fieldErrors.description}
              />
            </Card>

            <Card className="m-0 mb-2">
              <div className="mb-3">
                <span className="block text-sm font-medium text-gray-700">
                  Units to reserve
                </span>
                <p className="text-xs text-gray-500">
                  These units are promised to the booking. The assets that serve
                  them are chosen later, by scanning or assigning.
                </p>
              </div>

              {rows.length > 0 ? (
                <ModelQuantityRows
                  rows={rows}
                  quantities={selectionState.quantities}
                  onChange={(assetModelId, quantity) =>
                    dispatch({ type: "set_quantity", assetModelId, quantity })
                  }
                  onRemove={(assetModelId) =>
                    dispatch({ type: "remove_model", assetModelId })
                  }
                />
              ) : (
                <p className="text-sm text-gray-500">
                  No models left to book. Close this dialog and select at least
                  one model.
                </p>
              )}

              {/* The submitted list, in step with what the user can see: a row
                  dropped above is a model this booking never hears about. */}
              {rows.map((row, index) => (
                <Fragment key={row.assetModelId}>
                  <input
                    type="hidden"
                    name={`models[${index}].assetModelId`}
                    value={row.assetModelId}
                  />
                  <input
                    type="hidden"
                    name={`models[${index}].quantity`}
                    value={
                      selectionState.quantities[row.assetModelId] ??
                      DEFAULT_QUANTITY
                    }
                  />
                </Fragment>
              ))}

              {/* The models list has no input of its own to hang an error on,
                  so the server's refusal of it is rendered against the rows it
                  is about. */}
              {fieldErrors.models ? (
                <p className="mt-2 text-sm text-error-500">
                  {fieldErrors.models}
                </p>
              ) : null}
            </Card>

            {/* The server's own message, for a refusal no field above carries:
                a guard rather than a field error (a foreign model id, a
                workspace that cannot book at all), or a field this form does
                not render. */}
            {fetcherError && !hasFieldError ? (
              <p className="mt-2 text-sm text-error-500">{fetcherError}</p>
            ) : null}

            <div className="flex items-center gap-3">
              <Button
                type="button"
                variant="secondary"
                width="full"
                disabled={disabled}
                onClick={handleCloseDialog}
              >
                Cancel
              </Button>
              {/* `disabled` is the dialog's own fetcher state — the same value
                  `useDisabled(fetcher)` computes — because the form belongs to
                  BulkUpdateDialogContent's fetcher, not to navigation. */}
              <Button
                type="submit"
                variant="primary"
                width="full"
                disabled={
                  disabled ||
                  (rows.length === 0
                    ? { reason: "Select at least one model to book." }
                    : false)
                }
              >
                Confirm
              </Button>
            </div>
          </div>
        );
      }}
    </BulkUpdateDialogContent>
  );
}
