/**
 * The runs a note's text is shown in: plain text and links (`TextSegment`
 * from `@shelf/links`), and mentions, which the phone sets apart in an accent
 * style like the web's mention chip but never makes tappable.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./note-plain-text.ts} `markdocToSegments`, which emits them
 * @see {@link file://../components/links/linked-text.tsx} which renders them
 */
import type { TextSegment } from "@shelf/links";

/** A mention in a note: `@Name` or `@Admins`, shown apart, not tappable. */
export type MentionRun = { readonly type: "mention"; readonly text: string };

/** One run of a note's text. */
export type NoteRun = TextSegment | MentionRun;
