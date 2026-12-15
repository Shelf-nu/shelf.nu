import { useFetcher, useParams } from "react-router";
import { TrashIcon } from "~/components/icons/library";
import { Button } from "~/components/shared/button";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "~/components/shared/modal";
import { useDisabled } from "~/hooks/use-disabled";

export const DeleteLocationNote = ({ noteId }: { noteId: string }) => {
  const fetcher = useFetcher();
  const params = useParams();
  const disabled = useDisabled(fetcher);

  return (
    <AlertDialog>
      <div className="w-full">
        <AlertDialogTrigger asChild>
          <Button
            type="button"
            variant="link"
            className="w-full cursor-default items-center justify-start text-gray-800 hover:text-gray-800"
            data-test-id="deleteLocationNoteButton"
            icon="trash"
            width="full"
          >
            Delete
          </Button>
        </AlertDialogTrigger>
      </div>

      <AlertDialogContent>
        <AlertDialogHeader>
          <span className="flex size-12 items-center justify-center rounded-full bg-error-50 p-2 text-error-600">
            <TrashIcon />
          </span>
          <AlertDialogTitle>Delete note</AlertDialogTitle>
          <AlertDialogDescription>
            Are you sure you want to delete this note? This action cannot be
            undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button type="button" variant="secondary" disabled={disabled}>
              Cancel
            </Button>
          </AlertDialogCancel>

          <fetcher.Form
            method="delete"
            action={`/locations/${params.locationId}/note`}
          >
            <input type="hidden" name="noteId" value={noteId} />
            <Button
              className="border-error-600 bg-error-600 hover:border-danger-hover hover:bg-danger-hover"
              type="submit"
              data-test-id="confirmDeleteLocationNoteButton"
              disabled={disabled}
            >
              Delete
            </Button>
          </fetcher.Form>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
