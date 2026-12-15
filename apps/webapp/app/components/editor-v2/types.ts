import type { Command as PMCommand } from "prosemirror-state";

export type ToolbarBlock =
  | "paragraph"
  | "heading1"
  | "heading2"
  | "heading3"
  | "heading4"
  | "bullet_list"
  | "ordered_list"
  | "blockquote"
  | "raw_block";

export interface ToolbarState {
  block: ToolbarBlock;
  bold: boolean;
  italic: boolean;
  code: boolean;
  link: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export interface BubbleState {
  visible: boolean;
  left: number;
  top: number;
}

export interface SlashState {
  active: boolean;
  query: string;
  from: number;
  to: number;
  left: number;
  top: number;
}

export interface LinkDialogState {
  open: boolean;
  href: string;
  range: { from: number; to: number } | null;
}

export interface RawBlockDialogState {
  open: boolean;
  raw: string;
  pos: number | null;
}

export interface SlashCommandItem {
  id: string;
  label: string;
  description: string;
  aliases: string[];
  command: PMCommand;
}

/**
 * One person or role group the "@" picker offers: what the editor submits for
 * it (a user id, or `role:BASE`) and the name to show. A role also carries a
 * short line saying who it reaches, never who is in it.
 */
export interface MentionCandidate {
  /** A user id, or `role:<role>` for a role group. */
  id: string;
  /** The name the menu and the chip show. */
  name: string;
  /**
   * More words the entry is found by, never shown: a person's first and last
   * name, username and workspace name (only for an author who may open team
   * member pages), a role's singular label.
   */
  terms?: readonly string[];
  /** A role group's secondary line. */
  description?: string;
}

/** The open "@" picker: the query typed so far and where the menu sits. */
export interface MentionState {
  active: boolean;
  /** The text typed after "@". */
  query: string;
  /** Document position of the "@". */
  from: number;
  /** Document position of the caret, the end of the query. */
  to: number;
  /** Viewport coordinates of the menu's top-left corner. */
  left: number;
  top: number;
  /**
   * Viewport y of the top of the caret's line, so the menu can open above
   * it when there is no room below.
   */
  caretTop: number;
}

/**
 * Turns mentions on for an editor: where the picker reads who can be
 * mentioned, and the form field the picked user ids are submitted in.
 */
export interface EditorMentionsConfig {
  /** An API route answering `{ users, roles }` (`MentionCandidatesPayload`). */
  api: string;
  /**
   * Submitted as `fieldName[0]`, `fieldName[1]`: entry n is who the text's
   * `@[n]` stands for, empty for a number the text holds as typed text.
   */
  fieldName: string;
}
