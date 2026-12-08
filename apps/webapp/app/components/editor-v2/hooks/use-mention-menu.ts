/**
 * The editor's "@" mention picker.
 *
 * Typing "@" opens a menu of the people the author may mention here, read
 * from the API route the editor was given. Typing narrows it, the arrow keys
 * move through it, Enter or Tab inserts the highlighted person as a chip, and
 * Escape closes it. The chip is one inline node holding the person's user id;
 * the form submits the ids next to the text (see `serializeMarkdoc`).
 *
 * Modelled on `use-slash-commands.ts`: the ProseMirror keydown handler reads
 * refs, because it runs outside React's render and must see the menu as it is
 * at that keystroke.
 *
 * For screen readers the editor itself owns the list: it is a labelled
 * multi-line textbox with list autocomplete that gets `aria-expanded`,
 * `aria-controls` and `aria-activedescendant` while the menu is open, and
 * {@link describeMentionMenu} is announced in a live region.
 *
 * @see {@link file://./use-slash-commands.ts}
 * @see {@link file://../components/mention-menu.tsx}
 * @see {@link file://../mention-helpers.ts}
 */
import type { RefObject } from "react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSetAtom } from "jotai";
import type { Schema } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

import { pickedMentionNamesAtom } from "~/atoms/mention-names";
import useApiQuery from "~/hooks/use-api-query";
import {
  collectMentionUserIds,
  MENTION_NODE_NAME,
} from "~/modules/editor-v2/markdoc-utils";
import {
  describeMentionMenu,
  filterMentionCandidates,
  LEAF_PLACEHOLDER,
  readMentionCandidates,
  readMentionQuery,
} from "../mention-helpers";
import type {
  EditorMentionsConfig,
  MentionCandidate,
  MentionState,
} from "../types";

/** The DOM id of one option, for `aria-activedescendant`. */
export function mentionOptionId(menuId: string, userId: string): string {
  return `${menuId}-option-${userId}`;
}

/**
 * Drives the mention picker of one editor.
 *
 * @param config - Where to read who can be mentioned; undefined turns the
 *   picker off, and every returned handler then does nothing
 * @param schema - The editor schema
 * @param viewRef - The editor view
 * @returns The menu state and the handlers the editor wires in
 */
export function useMentionMenu(
  config: EditorMentionsConfig | undefined,
  schema: Schema,
  viewRef: RefObject<EditorView | null>
) {
  const enabled = Boolean(config);
  const menuId = useId();
  const setPickedNames = useSetAtom(pickedMentionNamesAtom);

  const { data, isLoading } = useApiQuery<unknown>({
    api: config?.api ?? "",
    enabled,
  });
  const candidates = useMemo(() => readMentionCandidates(data), [data]);

  const [mentionState, setMentionState] = useState<MentionState | null>(null);
  const mentionStateRef = useRef<MentionState | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionIndexRef = useRef(0);
  const optionsRef = useRef<MentionCandidate[]>([]);
  // Who the comment mentions already, read when the menu opens or moves.
  const [mentionedUserIds, setMentionedUserIds] = useState<string[]>([]);
  // The "@" the person closed the menu on with Escape. It stays closed for
  // that "@" until they type a new one.
  const dismissedFromRef = useRef<number | null>(null);

  /** Closes the menu. State and refs together: see `clearSlash`. */
  const clearMention = useCallback(() => {
    mentionStateRef.current = null;
    mentionIndexRef.current = 0;
    setMentionState(null);
    setMentionIndex(0);
  }, []);

  const updateMention = useCallback(
    (state: EditorState, view: EditorView) => {
      if (!enabled) return;
      const { selection } = state;
      const { $from } = selection;
      // No picker over a selection, or in a code block: a tag does not parse
      // there, so a chip would be submitted as plain text.
      if (!selection.empty || $from.parent.type.spec.code) {
        if (mentionStateRef.current) clearMention();
        return;
      }

      const query = readMentionQuery(
        $from.parent.textBetween(
          0,
          $from.parentOffset,
          undefined,
          LEAF_PLACEHOLDER
        )
      );
      if (query === null) {
        dismissedFromRef.current = null;
        if (mentionStateRef.current) clearMention();
        return;
      }

      const from = selection.from - query.length - 1;
      if (dismissedFromRef.current === from) return;
      dismissedFromRef.current = null;

      const next: MentionState = {
        active: true,
        query,
        from,
        to: selection.from,
        left: 0,
        top: 0,
      };
      try {
        const coords = view.coordsAtPos(from);
        next.left = coords.left;
        next.top = coords.bottom + 6;
      } catch {
        // Keep the top-left fallback when the position cannot be measured.
      }

      // The highlight restarts whenever the query changes the list.
      if (mentionStateRef.current?.query !== query) {
        mentionIndexRef.current = 0;
        setMentionIndex(0);
      }
      mentionStateRef.current = next;
      setMentionState(next);
      setMentionedUserIds(collectMentionUserIds(state.doc));
    },
    [clearMention, enabled]
  );

  const options = useMemo(
    () =>
      mentionState
        ? filterMentionCandidates({
            candidates,
            query: mentionState.query,
            mentionedUserIds,
          })
        : [],
    [candidates, mentionState, mentionedUserIds]
  );

  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  useEffect(() => {
    mentionIndexRef.current = mentionIndex;
  }, [mentionIndex]);

  const applyMention = useCallback(
    (candidate: MentionCandidate) => {
      const view = viewRef.current;
      const current = mentionStateRef.current;
      const nodeType = schema.nodes[MENTION_NODE_NAME];
      if (!view || !current || !nodeType) return;

      const { state } = view;
      const to = Math.min(state.selection.from, state.doc.content.size);
      // Only replace what is still the "@query" the menu was opened on.
      const typed = state.doc.textBetween(
        current.from,
        to,
        undefined,
        LEAF_PLACEHOLDER
      );
      clearMention();
      if (!typed.startsWith("@")) return;

      setPickedNames((names) => ({ ...names, [candidate.id]: candidate.name }));
      // The chip carries no marks, so it never lands inside inline code.
      // Nothing is added after it: the editor's text collapses white space,
      // so a space inserted here is dropped by the browser on the next
      // keystroke, while a space the person types is kept.
      const chip = nodeType.create({ id: candidate.id, name: candidate.name });
      view.dispatch(
        state.tr.replaceWith(current.from, to, chip).scrollIntoView()
      );
      view.focus();
    },
    [clearMention, schema, setPickedNames, viewRef]
  );

  const handleMentionKeyDown = useCallback(
    (event: KeyboardEvent) => {
      const state = mentionStateRef.current;
      if (!state?.active) return false;

      if (event.key === "Escape") {
        event.preventDefault();
        dismissedFromRef.current = state.from;
        clearMention();
        return true;
      }

      const list = optionsRef.current;
      if (list.length === 0) return false;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIndex((index) => (index + 1) % list.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex((index) => (index - 1 + list.length) % list.length);
        return true;
      }
      if (
        (event.key === "Enter" || event.key === "Tab") &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        event.preventDefault();
        applyMention(list[mentionIndexRef.current] ?? list[0]);
        return true;
      }
      return false;
    },
    [applyMention, clearMention]
  );

  const open = Boolean(mentionState?.active);
  const activeOption = open ? options[mentionIndex] ?? options[0] : undefined;
  const activeOptionId = activeOption
    ? mentionOptionId(menuId, activeOption.id)
    : undefined;

  // The editor owns the list: it keeps focus while the menu is open, so
  // the menu is tied to it with ARIA instead of moving focus.
  useEffect(() => {
    const dom = viewRef.current?.dom;
    if (!dom || !enabled) return;
    // The states below are only announced on an element with a role.
    dom.setAttribute("role", "textbox");
    dom.setAttribute("aria-multiline", "true");
    dom.setAttribute("aria-autocomplete", "list");
    if (config?.label) dom.setAttribute("aria-label", config.label);
    dom.setAttribute("aria-haspopup", "listbox");
    dom.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      dom.setAttribute("aria-controls", menuId);
    } else {
      dom.removeAttribute("aria-controls");
    }
    if (activeOptionId) {
      dom.setAttribute("aria-activedescendant", activeOptionId);
    } else {
      dom.removeAttribute("aria-activedescendant");
    }
  }, [activeOptionId, config?.label, enabled, menuId, open, viewRef]);

  const announcement = describeMentionMenu({
    open,
    loading: isLoading,
    options,
    index: mentionIndex,
  });

  return {
    menuId,
    mentionState,
    mentionIndex,
    mentionOptions: options,
    mentionLoading: isLoading,
    mentionAnnouncement: announcement,
    updateMention,
    applyMention,
    handleMentionKeyDown,
    setMentionIndex,
    clearMention,
  };
}
