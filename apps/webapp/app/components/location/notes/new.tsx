import { atom } from "jotai";
import type { FetcherWithComponents } from "react-router";
import { useParams } from "react-router";
import { MarkdownNoteForm } from "~/components/notes/markdown-note-form";

const isEditingAtom = atom(false);

export const NewLocationNote = ({
  fetcher,
}: {
  fetcher: FetcherWithComponents<any>;
}) => {
  const params = useParams();

  return (
    <MarkdownNoteForm
      // A new form for each record: going straight from one record's notes
      // page to another's (browser back and forward, or a link in a note)
      // keeps this page mounted, and must not carry a draft, or an open
      // editor, over to the other record.
      key={params.locationId}
      fetcher={fetcher}
      action={`/locations/${params.locationId}/note`}
      formId="NewLocationNoteForm"
      editingAtom={isEditingAtom}
    />
  );
};
