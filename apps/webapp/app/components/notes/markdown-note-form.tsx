import type { ChangeEvent, FocusEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAtom, useAtomValue, type PrimitiveAtom } from "jotai";
import type { FetcherWithComponents } from "react-router";
import { useZorm } from "react-zorm";
import { z } from "zod";

import { pickedMentionNamesAtom } from "~/atoms/mention-names";
import { forgetMentionCandidates } from "~/components/editor-v2/hooks/use-mention-menu";
import Input from "~/components/forms/input";
import { MarkdownEditor } from "~/components/markdown/markdown-editor";
import { Button } from "~/components/shared/button";
import { useAutoFocus } from "~/hooks/use-auto-focus";
import { useDisabled } from "~/hooks/use-disabled";
import { useFetcherOutcomeSinceOpen } from "~/hooks/use-fetcher-error-since-open";
import { NOTE_MAX_CONTENT_LENGTH } from "~/utils/constants";
import { isFormProcessing } from "~/utils/form";
import { stripMarkdocDelimiters } from "~/utils/markdoc-sanitize";
import { staleMentionMessage } from "~/utils/mention-markdoc";
import { tw } from "~/utils/tw";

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

/**
 * The form field that carries what each mention placeholder stands for: a
 * user id, or `role:<role>` for a role group.
 */
export const NOTE_MENTIONS_FIELD = "mentions";

/**
 * The most entries the mention field may carry: one per placeholder number,
 * and a number the text holds as typed text keeps an empty entry. The editor
 * gives a chip the lowest number nobody typed, and a note's length limit
 * leaves room for fewer than 1,000 typed placeholders, so every number it
 * can give is below this. It only bounds the input.
 */
const MAX_MENTION_ENTRIES = 1000;

/** The longest entry: a user id (64) or `role:<role>`. */
const MAX_MENTION_ENTRY_LENGTH = 64;

/**
 * Schema for a comment that can mention people and role groups: the text,
 * with a numbered placeholder (`@[0]`, `@[1]`) where each mention sits, and
 * what each number stands for (a user id or `role:<role>`). The entries are
 * only shaped here; the server decides which of them the author may mention.
 */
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
 * The refusal for chips naming people who can no longer be mentioned, with
 * each person named as the author's chip names them, when the answer lists
 * them (`refusedUserIds`) and every one of them was picked here.
 *
 * @param data - The answer to the save, or `null`
 * @param pickedNames - Names of people picked in the editor, by user id
 * @returns The message, or `null` to show the server's own
 */
export function refusedMentionMessage(
  data: unknown,
  pickedNames: Record<string, string>
): string | null {
  const ids = (
    data as { error?: { additionalData?: { refusedUserIds?: unknown } } } | null
  )?.error?.additionalData?.refusedUserIds;
  if (!Array.isArray(ids) || ids.length === 0) return null;
  const names = ids.map((id) =>
    typeof id === "string" && Object.hasOwn(pickedNames, id)
      ? pickedNames[id]
      : null
  );
  return names.every((name): name is string => name !== null)
    ? staleMentionMessage(names)
    : null;
}

/**
 * Shared markdown note form component used for creating notes on assets and bookings.
 *
 * Features:
 * - Dual mode: collapsed input that expands to full markdown editor on focus
 * - Keyboard shortcut support (Cmd/Ctrl+Enter to submit)
 * - Smart blur handling (stays open when clicking editor controls)
 * - Controls disabled only while a save is in flight
 * - The editor stays open until the server has saved the note, then closes
 * - A note the form refuses on the client, or the server refuses, leaves the
 *   editor open and editable with the error and the author's text, with or
 *   without mentions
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
  /** The answer to this opening's save: a refusal carries the server's words. */
  const outcome = useFetcherOutcomeSinceOpen(fetcher, isEditing);
  // A refused mention names each person as their chip does: the server sends
  // only their ids, and the author picked them by that name.
  const pickedNames = useAtomValue(pickedMentionNamesAtom);
  const refusalMessage =
    refusedMentionMessage(
      outcome.status === "rejected" ? fetcher.data : null,
      pickedNames
    ) ?? outcome.message;

  // Follows the request, never the click: a submit the client-side check
  // refuses sends no request, so nothing would ever re-enable the controls.
  const disabled = useDisabled(fetcher);
  // While the note is on its way the page already shows it (each notes list
  // renders the note being sent), so the editor steps aside instead of
  // showing the same text a second time. It stays mounted: a refusal brings
  // it back with the text and chips as they were. An accepted note counts as
  // sending until the editor has closed, so the full editor never shows again
  // for the render between the answer and the close.
  const sending =
    isFormProcessing(fetcher.state) || outcome.status === "accepted";

  // A form that goes away (another booking, another page) leaves no editor
  // marked open for the next form that shares the flag.
  useEffect(() => () => setIsEditing(false), [setIsEditing]);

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

  /** Whether a save the shortcut started is still running. */
  const shortcutSending = useRef(false);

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
        // Submit the form; the editor closes once the save is accepted. One
        // save at a time: `disabled` follows the request, and the ref covers a
        // second press before the page has rendered it.
        if (formElement && !disabled && !shortcutSending.current) {
          shortcutSending.current = true;
          void Promise.resolve(fetcher.submit(formElement)).finally(() => {
            shortcutSending.current = false;
          });
        }
        return true; // Event handled, prevent default
      }
      return false; // Event not handled
    },
    [disabled, fetcher, formElement]
  );

  // The editor never closes on submit, only on the answer: the server can
  // refuse a note, and the author's text (and chips) must still be there to
  // fix. A refusal keeps it open with the server's message. With mentions the
  // picker also loads its list again, since a refused mention means the list
  // it offered was out of date; `fetcher.data` is a dependency so a second
  // refusal in a row loads it again too.
  useEffect(() => {
    if (outcome.status === "accepted") setIsEditing(false);
    if (outcome.status !== "rejected") return;
    if (mentionsApi) forgetMentionCandidates(mentionsApi);
    // The editor stepped aside while the note was sending, which took focus
    // from it: give it back, once it shows again, so the author can fix the
    // text straight away.
    const frame = requestAnimationFrame(() => {
      // Unless the author has moved on to another field meanwhile.
      const active = document.activeElement;
      if (active && active !== document.body && !formElement?.contains(active))
        return;
      editorRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [
    editorRef,
    formElement,
    mentionsApi,
    outcome.status,
    setIsEditing,
    fetcher.data,
  ]);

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
      <fetcher.Form action={action} method="post" ref={combinedFormRef}>
        {isEditing && sending ? (
          <Input
            icon="write"
            className="text-gray-700"
            label={`Sending your ${editorLabel}`}
            hideLabel
            placeholder="Sending..."
            disabled
          />
        ) : null}
        {isEditing ? (
          <div
            data-testid="note-editor-box"
            className={tw(
              "relative flex flex-col pb-12 xl:pb-0",
              sending && "hidden"
            )}
          >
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
        {isEditing && refusalMessage && !sending ? (
          <div role="alert" className="mt-2 text-sm text-error-500">
            {refusalMessage}
          </div>
        ) : null}
      </fetcher.Form>
    </div>
  );
}
