/**
 * The hidden form fields that carry an editor's mentions, one per placeholder
 * number.
 *
 * Input n holds what the text's `@[n]` stands for: a user id or
 * `group:admins`, or an empty string for a number the text holds as typed
 * text. The inputs are named `fieldName[0]`, `fieldName[1]` and so on; the
 * server reads them as one array.
 *
 * @see {@link file://../../../modules/editor-v2/markdoc-utils.ts} `serializeEditorDocument`
 * @see {@link file://../../notes/markdown-note-form.tsx} the schema that reads them
 */

/**
 * @param props.fieldName - The form field the ids are submitted under
 * @param props.userIds - Entry n is what `@[n]` stands for; empty for none
 * @param props.disabled - Keeps the fields out of the submission
 */
export function MentionInputs({
  fieldName,
  userIds,
  disabled,
}: {
  fieldName: string;
  userIds: readonly string[];
  disabled?: boolean;
}) {
  return (
    <>
      {userIds.map((userId, index) => (
        <input
          // The position is the identity: entry n belongs to placeholder n.
          key={index}
          type="hidden"
          name={`${fieldName}[${index}]`}
          value={userId}
          disabled={disabled}
        />
      ))}
    </>
  );
}
