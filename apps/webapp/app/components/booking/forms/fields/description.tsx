/**
 * Booking Description field
 *
 * The free-text description shared by every booking form: the new-booking
 * form, the edit form on a booking's overview, and the two "create booking"
 * dialogs on the asset index. It shows a live character counter so the limit
 * is visible while typing; the limit itself is enforced by the form schema.
 *
 * @see {@link file://./../forms-schema.ts}
 * @see {@link file://./../../../../utils/booking-description.ts}
 */
import FormRow from "~/components/forms/form-row";
import Input from "~/components/forms/input";
import { BOOKING_DESCRIPTION_MAX_LENGTH } from "~/utils/constants";

/**
 * Renders the booking description textarea with its character counter.
 *
 * @param props.description - The stored description, if the booking has one
 * @param props.fieldName - The form field name the textarea submits under
 * @param props.disabled - Whether the field is read-only
 * @param props.error - Validation message to show under the field
 */
export function DescriptionField({
  description,
  fieldName,
  disabled,
  error,
}: {
  description: string | undefined;
  fieldName: string;
  disabled: boolean;
  error?: string;
}) {
  return (
    <FormRow
      rowLabel="Description"
      className="mobile-styling-only h-full border-b-0 p-0"
    >
      <Input
        label="Description"
        inputType="textarea"
        // why: without `characterLimit` the shared textarea caps input at a
        // default `maxLength` the user cannot see. The counter shows the real
        // limit and leaves enforcing it to the form schema.
        characterLimit={BOOKING_DESCRIPTION_MAX_LENGTH}
        hideLabel
        name={fieldName}
        disabled={disabled}
        error={error}
        className="mobile-styling-only w-full p-0"
        defaultValue={description || undefined}
        placeholder="Add a description..."
      />
    </FormRow>
  );
}
