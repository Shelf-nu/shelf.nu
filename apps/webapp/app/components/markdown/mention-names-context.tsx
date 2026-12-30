/**
 * Names for the mention tags rendered inside Markdown (activity notes), where
 * the loader's id-to-name map cannot be passed down as a prop.
 *
 * A comment stores a mention as a user id only. A page that shows comments
 * wraps them in `MentionNamesProvider` with the map its loader resolved
 * (`getMentionNamesForNotes`), and `MarkdownViewer` hands it to the `mention`
 * tag. Without a provider a mention shows the tag's unresolved fallback.
 *
 * `memberIds` lists who is still a member: only their chips may link to a team
 * member page (see `mention-component.tsx`). A former member is plain text.
 *
 * @see {@link file://./markdown-viewer.tsx}
 * @see {@link file://../../utils/markdoc.config.ts} the `mention` tag
 */
import { createContext, useContext } from "react";

/** Display name per mentioned user id. */
export type MentionNames = Record<string, string>;

/** What a page provides for the mention tags in its notes. */
export type MentionDirectory = {
  /** Display name per mentioned user id. */
  names: MentionNames;
  /** The mentioned ids that belong to a current member. */
  memberIds: readonly string[];
};

const MentionNamesContext = createContext<MentionDirectory | undefined>(
  undefined
);

/** Provides the loader's mention names to every Markdown viewer below it. */
export const MentionNamesProvider = MentionNamesContext.Provider;

/**
 * The mention names and members provided above this component, if any.
 *
 * @returns The directory, or undefined without a provider
 */
export function useMentionNames(): MentionDirectory | undefined {
  return useContext(MentionNamesContext);
}
