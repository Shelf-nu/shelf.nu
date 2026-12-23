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
      // A new form for each record: moving to another one (the header's
      // next and previous arrows keep this page mounted) never carries a
      // draft, or an open editor, over to it.
      key={params.locationId}
      fetcher={fetcher}
      action={`/locations/${params.locationId}/note`}
      formId="NewLocationNoteForm"
      editingAtom={isEditingAtom}
    />
  );
};
