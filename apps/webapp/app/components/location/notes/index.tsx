import { useFetcher, useLoaderData } from "react-router";
import type { NoteWithUser } from "~/components/assets/notes/note";
import { Note } from "~/components/assets/notes/note";
import { LinkTitlesProvider } from "~/components/links/link-titles-context";
import { Button } from "~/components/shared/button";
import { LOCATION_NOTE_FETCHER_KEY_PREFIX } from "~/hooks/use-nprogress";
import { useUserData } from "~/hooks/use-user-data";
import type { loader } from "~/routes/_layout+/locations.$locationId.activity";
import { isFormProcessing } from "~/utils/form";
import { LocationNoteActionsDropdown } from "./actions-dropdown";
import { NewLocationNote } from "./new";

export const LocationNotes = ({
  canCreate = true,
  canDelete = true,
}: {
  canCreate?: boolean;
  canDelete?: boolean;
} = {}) => {
  const { location, notes, linkTitles } = useLoaderData<typeof loader>();

  /* Using user data here for the Note component generated for frontend only as per the optimistic UI approach */
  const user = useUserData();

  const hasNotes = notes && notes.length > 0;

  /* Importing fetcher here in the parent file such that we can use fetcher's states to know the status of form processing and form data render the frontend component on the fly (Optimistic UI) and in the new note form this fetcher is passed as a prop */
  // One per location, so a note sending on one never shows on another.
  const fetcher = useFetcher({
    key: `${LOCATION_NOTE_FETCHER_KEY_PREFIX}${location.id}`,
  });
  let onSubmissionContent = "";
  /* Getting the form data using fetcher and storing the content of form in onSubmissionContent Variable */
  if (fetcher.formData) {
    for (const data of fetcher.formData.entries()) {
      onSubmissionContent = data[1].toString();
    }
  }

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
          to={`/locations/${location.id}/activity.csv`}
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
      {canCreate ? <NewLocationNote fetcher={fetcher} /> : null}
      {hasNotes || optimisticNote ? (
        <LinkTitlesProvider value={linkTitles}>
          <ul className="notes-list mt-8 w-full">
            {/* Render optimistic note using the same Note component */}
            {optimisticNote && (
              <Note
                key={optimisticNote.id}
                note={optimisticNote}
                actionsDropdown={
                  canDelete ? (
                    <LocationNoteActionsDropdown noteId={optimisticNote.id} />
                  ) : undefined
                }
              />
            )}
            {/* Render all existing notes */}
            {(notes as NoteWithUser[]).map((note) => (
              <Note
                key={note.id}
                note={note}
                actionsDropdown={
                  canDelete ? (
                    <LocationNoteActionsDropdown noteId={note.id} />
                  ) : undefined
                }
              />
            ))}
          </ul>
        </LinkTitlesProvider>
      ) : (
        <div className="flex h-[500px] items-center justify-center">
          <div className="flex flex-col items-center justify-center p-[16px] text-center md:p-[50px]">
            <img
              src="/static/images/no-notes.svg"
              alt="Graphic for no notes"
              className="mb-6 w-[172px]"
            />
            <h4>No Notes</h4>
            <p>
              Your location{" "}
              <span className="font-semibold">{location?.name ?? "—"}</span> has
              no notes
              <br />
              attached to it.
            </p>
          </div>
        </div>
      )}
    </div>
  );
};
