import { atom } from "jotai";
import type { FetcherWithComponents } from "react-router";
import { useParams } from "react-router";
import { MarkdownNoteForm } from "~/components/notes/markdown-note-form";

const isEditingAtom = atom(false);

export const NewBookingNote = ({
  fetcher,
}: {
  fetcher: FetcherWithComponents<any>;
}) => {
  const params = useParams();

  return (
    <MarkdownNoteForm
      // A new form for each record: moving to another one (the header's
      // next and previous arrows keep this page mounted) never carries a
      // draft, or an open editor, over to it.
      key={params.bookingId}
      fetcher={fetcher}
      action={`/bookings/${params.bookingId}/activity`}
      formId="NewBookingNote"
      editingAtom={isEditingAtom}
      mentionsApi={`/api/bookings/${params.bookingId}/mention-candidates`}
    />
  );
};
