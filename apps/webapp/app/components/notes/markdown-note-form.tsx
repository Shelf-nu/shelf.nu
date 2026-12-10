import type { ChangeEvent, FocusEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAtom, type PrimitiveAtom } from "jotai";
import type { FetcherWithComponents } from "react-router";
import { useZorm } from "react-zorm";
import { z } from "zod";

import { forgetMentionCandidates } from "~/components/editor-v2/hooks/use-mention-menu";
import Input from "~/components/forms/input";
import { MarkdownEditor } from "~/components/markdown/markdown-editor";
import { Button } from "~/components/shared/button";
import { useAutoFocus } from "~/hooks/use-auto-focus";
import { useFetcherOutcomeSinceOpen } from "~/hooks/use-fetcher-error-since-open";
import { NOTE_MAX_CONTENT_LENGTH } from "~/utils/constants";
import { stripMarkdocDelimiters } from "~/utils/markdoc-sanitize";

/**
 * Schema for a user-written note or comment.
 *
 * Notes render through Markdoc, so a `{%` / `%}` typed by a user would become
 * a live tag for everyone who views the note (a forged status badge, or a
 * `date` tag that breaks the page). The editor never produces those
 * delimiters, so they are stripped before the length check and the stored
 * content only ever carries markdown.
 */
export const MarkdownNoteSchema = z.object({
  content: z
    .string()
    .max(
      NOTE_MAX_CONTENT_LENGTH,
      `Note must be ${NOTE_MAX_CONTENT_LENGTH} characters or fewer`
    )
    .transform(stripMarkdocDelimiters)
    .pipe(z.string().min(3, "Content is required")),
});

/** Added to the collapsed box's text where the editor offers mentions. */
export const MENTION_PLACEHOLDER_HINT = ", type @ to mention someone";

/** The form field that carries the user id of each mention placeholder. */
export const NOTE_MENTIONS_FIELD = "mentions";

/**
 * Schema for a comment that can mention people: the text, with a numbered
 * placeholder (`@[0]`, `@[1]`) where each mention sits, and the user id each
 * number stands for. The ids are only shaped here; the server decides which
 * of them the author may mention.
 */
/**
 * The most entries the mention field may carry. One entry per placeholder
 * number, and a number the text holds as typed text keeps an empty entry, so
 * this is above the ten mentions a comment counts; it only bounds the input.
 */
const MAX_MENTION_ENTRIES = 100;

/** The longest entry: a user id (64) or `group:<name>`. */
const MAX_MENTION_ENTRY_LENGTH = 64;

export const MarkdownNoteWithMentionsSchema = MarkdownNoteSchema.extend({
  [NOTE_MENTIONS_FIELD]: z
    .array(z.string().max(MAX_MENTION_ENTRY_LENGTH))
    .max(MAX_MENTION_ENTRIES)
    .optional(),
});

interface MarkdownNoteFormProps {
  fetcher: FetcherWithComponents<any>;
  /** Jotai atom for managing editing state - shared across component instances */
  editingAtom: PrimitiveAtom<boolean>;
  /** Form submission endpoint (e.g., /assets/:id/note) */
  action: string;
  /** Unique form identifier for Zorm validation */
  formId: string;
  placeholder?: string;
  submitLabel?: string;
  cancelLabel?: string;
  editorLabel?: string;
  /**
   * The API route that lists who this author may mention here. When set,
   * typing "@" in the editor opens a picker fed by it and the form submits
   * the picked user ids in {@link NOTE_MENTIONS_FIELD}.
   */
  mentionsApi?: string;
}

/**
 * Shared markdown note form component used for creating notes on assets and bookings.
 *
 * Features:
 * - Dual mode: collapsed input that expands to full markdown editor on focus
 * - Keyboard shortcut support (Cmd/Ctrl+Enter to submit)
 * - Smart blur handling (stays open when clicking editor controls)
 * - Optimistic UI with disabled state during submission
 *
 * The editing state is managed via a Jotai atom passed from the parent,
 * allowing the state to persist across re-renders.
 */
export function MarkdownNoteForm({
  fetcher,
  editingAtom,
  action,
  formId,
  placeholder = "Leave a note",
  submitLabel = "Create note",
  cancelLabel = "Cancel",
  editorLabel = "note",
  mentionsApi,
}: MarkdownNoteFormProps) {
  const zo = useZorm(formId, MarkdownNoteSchema);
  const hasError = zo.errors.content()?.message;
  const [isEditing, setIsEditing] = useAtom(editingAtom);
  /**
   * Auto-focus the editor when entering edit mode for better UX.
   * Defers focus to the next animation frame so the textarea is mounted.
   */
  const editorRef = useAutoFocus<HTMLTextAreaElement>({ when: isEditing });
  const [formElement, setFormElement] = useState<HTMLFormElement | null>(null);
  const isDone = fetcher.state === "idle" && fetcher.data != null;
  const keepOpenUntilSaved = Boolean(mentionsApi);
  /** The answer to this opening's save: a refusal carries the server's words. */
  const outcome = useFetcherOutcomeSinceOpen(fetcher, isEditing);

  // Tracks whether form controls should be disabled during submission
  const [disabled, setDisabled] = useState(false);

  /**
   * Handles form submission with optimistic UI updates.
   *
   * Immediately:
   * - Closes the editor (optimistic UX)
   * - Disables form controls to prevent double submissions
   *
   * The editor will be re-enabled when fetcher completes (see useEffect below)
   */
  const handleSubmit = () => {
    // With mentions the editor stays open until the comment is saved: the
    // server can refuse a mention, and the author's text and chips must
    // still be there to fix.
    if (!keepOpenUntilSaved) setIsEditing(false); // Close editor optimistically
    setDisabled(true);
  };

  /**
   * Smart blur handler that only collapses the editor when appropriate.
   *
   * Stays open when user clicks:
   * - Markdown preview links (A tags)
   * - Submit/Cancel buttons (BUTTON tags)
   * - Markdown preview tabs (elements with tabpanel role)
   *
   * Only collapses when:
   * - Content is empty AND
   * - User clicks outside the editor controls
   */
  const handleBlur = (
    event: ChangeEvent<HTMLTextAreaElement> & FocusEvent<HTMLTextAreaElement>
  ) => {
    const content = event.currentTarget.value;
    const clickedTarget =
      event?.relatedTarget?.tagName === "A" ||
      event?.relatedTarget?.tagName === "BUTTON" ||
      event?.relatedTarget?.role === "tabpanel";

    // Don't collapse if user clicked on editor controls
    if (clickedTarget) return;

    // Collapse editor only if content is empty
    if (content === "") {
      setIsEditing(false);
    }
  };

  /**
   * Keyboard shortcut handler for quick submission.
   *
   * Cmd+Enter (Mac) or Ctrl+Enter (Windows/Linux) submits the form
   * Returns true when the event is handled to prevent default behavior
   */
  const handleKeyDown = useCallback(
    (event: KeyboardEvent): boolean => {
      // Check for Cmd+Enter or Ctrl+Enter
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        // Optimistically close the editor, unless it waits for the save
        if (!keepOpenUntilSaved) setIsEditing(false);
        // Disable form to prevent double submissions
        setDisabled(true);
        // Submit the form
        if (formElement) {
          void fetcher.submit(formElement);
        }
        return true; // Event handled, prevent default
      }
      return false; // Event not handled
    },
    [fetcher, formElement, keepOpenUntilSaved, setIsEditing]
  );

  /**
   * Ensure editor is closed when form submission completes successfully.
   *
   * Acts as a backup to the optimistic close in handleSubmit: we watch the
   * fetcher's idle+data transition and collapse the editor then. Implemented
   * with a ref-tracked previous value (instead of a useEffect) so the close
   * is applied during render without an extra commit phase.
   */
  const prevIsDone = useRef(isDone);
  if (isDone && !prevIsDone.current) {
    prevIsDone.current = true;
    if (!keepOpenUntilSaved) setIsEditing(false);
  } else if (!isDone && prevIsDone.current) {
    prevIsDone.current = false;
  }

  // With mentions: close once the comment is saved. A refusal keeps the
  // editor open with its message, and the picker loads its list again, since
  // a refused mention means the list it offered was out of date.
  useEffect(() => {
    if (!keepOpenUntilSaved) return;
    if (outcome.status === "accepted") setIsEditing(false);
    if (outcome.status === "rejected" && mentionsApi) {
      forgetMentionCandidates(mentionsApi);
    }
  }, [keepOpenUntilSaved, mentionsApi, outcome.status, setIsEditing]);

  /**
   * Re-enable form controls when fetcher completes.
   *
   * This resets the disabled state after submission finishes,
   * allowing the user to create another note if needed.
   */
  useEffect(() => {
    if (fetcher.state === "idle") {
      setDisabled(false);
    }
  }, [fetcher.state]);

  // Combine refs for both Zorm and our form state
  const combinedFormRef = useCallback(
    (node: HTMLFormElement | null) => {
      setFormElement(node);
      zo.ref(node);
    },
    [zo]
  );

  return (
    <div>
      <fetcher.Form
        action={action}
        method="post"
        ref={combinedFormRef}
        onSubmit={handleSubmit}
      >
        {isEditing ? (
          <div className="relative flex flex-col pb-12 xl:pb-0">
            <MarkdownEditor
              label={editorLabel}
              defaultValue=""
              name={zo.fields.content()}
              placeholder={placeholder}
              rows={4}
              ref={editorRef}
              className="rounded-b-none"
              onBlur={handleBlur}
              onKeyDown={handleKeyDown as any}
              disabled={disabled}
              mentions={
                mentionsApi
                  ? { api: mentionsApi, fieldName: NOTE_MENTIONS_FIELD }
                  : undefined
              }
            />
            {/* Action buttons positioned in top-right corner */}
            <div className="flex justify-end gap-1 md:absolute md:right-2 md:top-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setIsEditing(false)}
                disabled={disabled}
              >
                {cancelLabel}
              </Button>
              <Button type="submit" size="sm" disabled={disabled}>
                {submitLabel}
              </Button>
            </div>
          </div>
        ) : (
          // Collapsed mode: Simple input that expands on focus. Where
          // mentions are on, it says how to mention someone.
          <Input
            icon="write"
            className="text-gray-700"
            label=""
            placeholder={
              mentionsApi
                ? `${placeholder}${MENTION_PLACEHOLDER_HINT}`
                : placeholder
            }
            onFocus={() => setIsEditing(true)}
          />
        )}

        {hasError ? (
          <div className="text-sm text-error-500">{hasError}</div>
        ) : null}
        {keepOpenUntilSaved && isEditing && outcome.message ? (
          <div role="alert" className="mt-2 text-sm text-error-500">
            {outcome.message}
          </div>
        ) : null}
      </fetcher.Form>
    </div>
  );
}
