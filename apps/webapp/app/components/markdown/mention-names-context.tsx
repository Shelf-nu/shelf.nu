/**
 * Names for the mention tags rendered inside Markdown (activity notes), where
 * the loader's id-to-name map cannot be passed down as a prop.
 *
 * A comment stores a mention as a user id only. A page that shows comments
 * wraps them in `MentionNamesProvider` with the map its loader resolved
 * (`getMentionNamesForNotes`), and `MarkdownViewer` hands it to the `mention`
 * tag. Without a provider a mention shows the tag's unresolved fallback.
 *
 * @see {@link file://./markdown-viewer.tsx}
 * @see {@link file://../../utils/markdoc.config.ts} the `mention` tag
 */
import { createContext, useContext } from "react";

/** Display name per mentioned user id. */
export type MentionNames = Record<string, string>;

const MentionNamesContext = createContext<MentionNames | undefined>(undefined);

/** Provides the loader's mention names to every Markdown viewer below it. */
export const MentionNamesProvider = MentionNamesContext.Provider;

/**
 * The mention names provided above this component, if any.
 *
 * @returns The names keyed by user id, or undefined without a provider
 */
export function useMentionNames(): MentionNames | undefined {
  return useContext(MentionNamesContext);
}
