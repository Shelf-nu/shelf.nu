/**
 * Names of the people picked in a mention picker during this visit.
 *
 * A comment is submitted with user ids only, so the comment shown while the
 * submission is in flight has no names of its own. The picker records each
 * person it inserts here, and the optimistic comment reads the names back.
 * Once the loader answers, its own id-to-name map is the source.
 *
 * @see {@link file://../components/editor-v2/hooks/use-mention-menu.ts} writes
 * @see {@link file://../components/booking/notes/index.tsx} reads
 */
import { atom } from "jotai";

/** Display name per picked user id. */
export const pickedMentionNamesAtom = atom<Record<string, string>>({});
