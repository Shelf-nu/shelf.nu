/**
 * Owns the lifetime of a bulk dialog's form, including its client validation.
 * Place this outside the component that calls useZorm.
 */
import { Fragment, useState } from "react";
import type { ReactNode } from "react";
import { useAtomValue } from "jotai";
import { bulkDialogAtom } from "~/atoms/bulk-update-dialog";
import type { BulkDialogType } from "./bulk-update-dialog";

/**
 * Starts each opening with fresh form state by remounting its owner.
 * Keeps it mounted on close so in-flight work can finish its cleanup.
 */
export function BulkDialogSession({
  type,
  children,
}: {
  type: BulkDialogType;
  children: ReactNode;
}) {
  const isOpen = useAtomValue(bulkDialogAtom)[type] === true;
  const [session, setSession] = useState({ isOpen, revision: 0 });

  if (session.isOpen !== isOpen) {
    setSession({
      isOpen,
      revision: session.revision + (isOpen ? 1 : 0),
    });
  }

  return <Fragment key={session.revision}>{children}</Fragment>;
}
