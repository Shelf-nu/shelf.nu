import type { ReactNode } from "react";
import { MarkdownViewer } from "~/components/markdown/markdown-viewer";
import { SystemNoteViewer } from "~/components/markdown/system-note-viewer";
import { Button } from "~/components/shared/button";
import { DateS } from "~/components/shared/date";
import { Switch } from "~/components/shared/switch";
import { Tag } from "~/components/shared/tag";
import { timeAgo } from "~/utils/time-ago";
import { tw } from "~/utils/tw";
import type { UserNameFields } from "~/utils/user";
import { resolveUserDisplayName } from "~/utils/user";

/**
 * Generic note type that works for both asset notes and booking notes
 */
export type NoteWithUser = {
  id: string;
  content: string;
  type: "COMMENT" | "UPDATE";
  createdAt: string | Date;
  user?: UserNameFields;
  /** Optional audit asset information for notes created on specific assets */
  auditAsset?: {
    id: string;
    asset: {
      id: string;
      title: string;
    };
  } | null;
};

interface NoteProps {
  note: NoteWithUser;
  /** Optional actions dropdown component to render in the comment header */
  actionsDropdown?: ReactNode;
  /** Base URL for asset links (e.g., '/audits/audit-id/scan') */
  assetLinkBase?: string;
  /** The element id a link can point at, such as `comment-<noteId>`. */
  anchorId?: string;
  /**
   * Tint the note for a moment, for the one a link opened. Turning it off
   * fades the tint out (instantly with reduced motion).
   */
  highlighted?: boolean;
}

export const Note = ({
  note,
  actionsDropdown,
  assetLinkBase,
  anchorId,
  highlighted = false,
}: NoteProps) => (
  <li
    key={note.id}
    id={anchorId}
    // Focused by the page that opened it, so a screen reader starts here.
    tabIndex={anchorId ? -1 : undefined}
    className={tw(
      "note mb-2 rounded border transition-colors duration-1000 focus:outline-none md:mb-4",
      highlighted ? "border-primary-300 bg-primary-50" : "bg-white"
    )}
  >
    <Switch>
      <Comment
        when={note.type === "COMMENT"}
        note={note}
        actionsDropdown={actionsDropdown}
        assetLinkBase={assetLinkBase}
      />
      <Update when={note.type === "UPDATE"} note={note} />
    </Switch>
  </li>
);

const Update = ({ note }: { note: NoteWithUser; when?: boolean }) => (
  <div className="px-3.5 py-3">
    <div className="message flex flex-1 flex-col items-start gap-2 md:flex-row">
      <Tag>
        <DateS date={note.createdAt} includeTime />
      </Tag>{" "}
      <SystemNoteViewer content={note.content} />
    </div>
  </div>
);

const Comment = ({
  note,
  actionsDropdown,
  assetLinkBase,
}: {
  note: NoteWithUser;
  actionsDropdown?: ReactNode;
  assetLinkBase?: string;
  when?: boolean;
}) => (
  <>
    <header className="flex justify-between border-b px-3.5 py-3 text-text-xs md:text-text-sm">
      <div>
        <Tag>
          <DateS date={note.createdAt} includeTime />
        </Tag>{" "}
        <span className="commentator font-medium text-gray-900">
          {note.user ? resolveUserDisplayName(note.user) : "Unknown"}
        </span>{" "}
        <span className="text-gray-600">{timeAgo(note.createdAt)}</span>
        {note.auditAsset && assetLinkBase && (
          <>
            {" "}
            <span className="text-gray-600">on</span>{" "}
            <Button
              to={`${assetLinkBase}/${note.auditAsset.id}/details`}
              variant="link-gray"
            >
              {note.auditAsset.asset.title}
            </Button>
          </>
        )}
      </div>
      {actionsDropdown}
    </header>
    <div className="message px-3.5 py-3">
      {/* Author-written content: the editor's link dialog makes external links
          a deliberate feature here. System notes (the `Update` variant above)
          get the default `false` — their text is assembled by us from entity
          names, so an external link in one was injected. */}
      <MarkdownViewer content={note.content} allowExternalLinks linkChips />
    </div>
  </>
);
