/**
 * The reason a booking picker's save was refused, shown in its footer.
 *
 * A refused save returns `data(error(reason))` instead of the redirect, and
 * the picker stays open. The footer says why, so the refusal does not depend on
 * the toast `error()` emits, which needs a live event stream. `role="alert"`
 * makes it audible: it appears after Confirm, and nothing else moves focus to it.
 *
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.manage-assets.tsx}
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.manage-kits.tsx}
 */
import { useActionData } from "react-router";
import type { DataOrErrorResponse } from "~/utils/http.server";

/** Renders the refused save's message, or nothing when the last save had none. */
export function PickerSaveError() {
  const actionData = useActionData<DataOrErrorResponse>();
  const message =
    actionData && "error" in actionData && actionData.error?.message
      ? actionData.error.message
      : null;
  if (!message) return null;
  return (
    <p role="alert" className="text-[12px] text-error-500">
      {message}
    </p>
  );
}
