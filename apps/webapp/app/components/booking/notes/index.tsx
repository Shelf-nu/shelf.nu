import { useMemo } from "react";
import { useAtomValue } from "jotai";
import { useFetcher, useLoaderData } from "react-router";
import { pickedMentionNamesAtom } from "~/atoms/mention-names";
import type { NoteWithUser } from "~/components/assets/notes/note";
import { Note } from "~/components/assets/notes/note";
import { LinkTitlesProvider } from "~/components/links/link-titles-context";
import { MentionNamesProvider } from "~/components/markdown/mention-names-context";
import { NOTE_MENTIONS_FIELD } from "~/components/notes/markdown-note-form";
import { Button } from "~/components/shared/button";
import { useLinkedComment } from "~/hooks/use-linked-comment";
import { NOTE_FETCHER_KEY_PREFIX } from "~/hooks/use-nprogress";
import { useUserData } from "~/hooks/use-user-data";
import { bookingCommentAnchorId } from "~/modules/booking-note/comment-link";
import type { loader } from "~/routes/_layout+/bookings.$bookingId.activity";
import { isFormProcessing } from "~/utils/form";
import {
  buildNoteContentWithMentions,
  mentionRoleFromPick,
  isMentionUserId,
} from "~/utils/mention-markdoc";
import { resolveUserDisplayName } from "~/utils/user";
import { BookingActionsDropdown } from "./actions-dropdown";
import { NewBookingNote } from "./new";

/**
 * The comment to show while its submission is in flight: the submitted text
 * with each `@[n]` placeholder turned into the mention tag it stands for, so
 * it renders like the saved comment will. Display only: the server decides on
 * its own who a comment mentions.
 *
 * @param formData - The submission in flight
 * @returns The content to show, or an empty string when there is none
 */
export function optimisticNoteContent(formData: FormData): string {
  const content = formData.get("content");
  if (typeof content !== "string" || !content) return "";

  const mentionUserIds: string[] = [];
  for (const [name, value] of formData.entries()) {
    const index = new RegExp(`^${NOTE_MENTIONS_FIELD}\\[(\\d+)\\]$`).exec(name);
    if (index && typeof value === "string") {
      mentionUserIds[Number(index[1])] = value;
    }
  }

  const built = buildNoteContentWithMentions({
    content,
    mentionUserIds,
    allowedUserIds: mentionUserIds.filter(isMentionUserId),
    allowedRoles: mentionUserIds.flatMap((entry) => {
      const role = mentionRoleFromPick(entry);
      return role ? [role] : [];
    }),
  });
  // A comment the server will refuse is not shown as if it were saved.
  return built.ok ? built.content : "";
}

/**
 * The name a note's actions menu says it acts on: the author's display name,
 * or "Unknown" for a note whose author is gone, as the note itself shows.
 *
 * @param note - The note the menu belongs to
 * @returns The author's name
 */
const noteAuthorName = (note: NoteWithUser) =>
  note.user ? resolveUserDisplayName(note.user) : "Unknown";

/**
 * The names and members the comments render mention chips with: the
 * loader's answer, plus the people picked in the editor on this visit that it
 * has not answered for yet. Someone picked counts as a member until the
 * loader names them; from then on its answer decides, so someone who left is
 * no longer linked.
 *
 * @param args.picked - Names of people picked in the editor, by user id
 * @param args.names - The loader's names, by user id
 * @param args.memberIds - The loader's current members
 * @returns The names and member ids to render with
 */
export function mergeMentionNames({
  picked,
  names,
  memberIds,
}: {
  picked: Record<string, string>;
  names: Record<string, string>;
  memberIds: readonly string[];
}): { names: Record<string, string>; memberIds: string[] } {
  return {
    names: { ...picked, ...names },
    memberIds: [
      ...new Set([
        ...Object.keys(picked).filter((id) => !Object.hasOwn(names, id)),
        ...memberIds,
      ]),
    ],
  };
}

export const BookingNotes = () => {
  const { booking, linkTitles, mentionNames, mentionMemberIds } =
    useLoaderData<typeof loader>();
  // Names of people picked in the editor on this visit: a comment still being
  // saved mentions people the loader has not answered for yet. The picker
  // offers current members only, so they count as members until it answers;
  // once it has, its answer decides (someone who left is no longer linked).
  const pickedMentionNames = useAtomValue(pickedMentionNamesAtom);
  const allMentionNames = useMemo(
    () =>
      mergeMentionNames({
        picked: pickedMentionNames,
        names: mentionNames,
        memberIds: mentionMemberIds,
      }),
    [pickedMentionNames, mentionNames, mentionMemberIds]
  );

  /* Using user data here for the BookingNote component generated for frontend only as per the optimistic UI approach */
  const user = useUserData();

  const hasNotes = booking?.notes && booking?.notes.length > 0;

  // A link to one comment (`?comment=<noteId>`) scrolls to and tints it.
  const commentIds = useMemo(
    () =>
      ((booking?.notes ?? []) as NoteWithUser[])
        .filter((note) => note.type === "COMMENT")
        .map((note) => note.id),
    [booking?.notes]
  );
  const linkedCommentId = useLinkedComment(commentIds);

  /* Importing fetcher here in the parent file such that we can use fetcher's states to know the status of form processing and form data render the frontend component on the fly (Optimistic UI) and in the new note form this fetcher is passed as a prop */
  // One per booking: a comment still sending on one booking must not show on
  // another.
  const fetcher = useFetcher({
    key: `${NOTE_FETCHER_KEY_PREFIX}${booking.id}`,
  });
  const onSubmissionContent = fetcher.formData
    ? optimisticNoteContent(fetcher.formData)
    : "";

  // Create optimistic note data that matches the NoteWithUser shape
  const optimisticNote: NoteWithUser | null =
    isFormProcessing(fetcher.state) && onSubmissionContent
      ? {
          id: "optimistic-note", // Temporary ID for optimistic UI
          content: onSubmissionContent,
          type: "COMMENT",
          createdAt: new Date().toISOString(),
          // Pass the row through: re-listing the name fields here drops
          // `displayName` and the author's own comment renders under their
          // legal name until the next revalidation.
          user: user ?? undefined,
        }
      : null;

  return (
    <div className="relative">
      {hasNotes ? (
        <Button
          to={`/bookings/${booking.id}/activity.csv`}
          variant="secondary"
          className={
            "absolute right-0 top-[-58px] hidden px-2 py-1 text-sm md:inline-flex"
          }
          download
          reloadDocument
        >
          Export activity CSV
        </Button>
      ) : null}
      <NewBookingNote fetcher={fetcher} />
      {/* The note being sent shows here too, so the first comment on an
          empty list appears at once. */}
      {hasNotes || optimisticNote ? (
        <LinkTitlesProvider value={linkTitles}>
          <MentionNamesProvider value={allMentionNames}>
            <ul className="notes-list mt-8 w-full">
              {/* Render optimistic note using the same Note component */}
              {optimisticNote && (
                <Note
                  key={optimisticNote.id}
                  note={optimisticNote}
                  actionsDropdown={
                    <BookingActionsDropdown
                      noteId={optimisticNote.id}
                      authorName={noteAuthorName(optimisticNote)}
                    />
                  }
                />
              )}
              {/* Render all existing notes */}
              {((booking.notes ?? []) as NoteWithUser[]).map((note) => (
                <Note
                  key={note.id}
                  note={note}
                  actionsDropdown={
                    <BookingActionsDropdown
                      noteId={note.id}
                      authorName={noteAuthorName(note)}
                    />
                  }
                  anchorId={
                    note.type === "COMMENT"
                      ? bookingCommentAnchorId(note.id)
                      : undefined
                  }
                  highlighted={note.id === linkedCommentId}
                />
              ))}
            </ul>
          </MentionNamesProvider>
        </LinkTitlesProvider>
      ) : (
        <div className="flex h-[500px] items-center  justify-center">
          <div className="flex flex-col items-center justify-center p-[16px] text-center md:p-[50px]">
            <img
              src="/static/images/no-notes.svg"
              alt="Graphic for no notes"
              className="mb-6 w-[172px]"
            />
            <h4>No Notes</h4>
            <p>
              Your booking `{booking?.name}` has no notes <br />
              attached to it.
            </p>
          </div>
        </div>
      )}
    </div>
  );
};
