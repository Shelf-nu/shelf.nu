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

/** One person the "@" picker offers: a user id and the name to show. */
export interface MentionCandidate {
  id: string;
  name: string;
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
}

/**
 * Turns mentions on for an editor: where the picker reads who can be
 * mentioned, and the form field the picked user ids are submitted in.
 */
export interface EditorMentionsConfig {
  /** An API route answering `{ users: MentionCandidate[] }`. */
  api: string;
  /** Submitted as `fieldName[0]`, `fieldName[1]`, one per mention chip. */
  fieldName: string;
  /**
   * The editor's accessible name. The editor fills it in from its own label;
   * a caller does not set it.
   */
  label?: string;
}
