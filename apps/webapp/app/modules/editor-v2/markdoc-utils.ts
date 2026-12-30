import Markdoc from "@markdoc/markdoc";
import MarkdownIt from "markdown-it";
import {
  defaultMarkdownParser,
  defaultMarkdownSerializer,
  MarkdownParser,
  MarkdownSerializer,
} from "prosemirror-markdown";
import {
  Fragment,
  Schema,
  type Node as ProseMirrorNode,
  type NodeSpec,
} from "prosemirror-model";
import { schema as basicSchema } from "prosemirror-schema-basic";
import { addListNodes } from "prosemirror-schema-list";
import { generateClientId } from "~/utils/id/client-id";
import { stripMarkdocDelimiters } from "~/utils/markdoc-sanitize";
import { MENTION_CHIP_CLASS } from "~/utils/markdoc.config";

/** The schema name of the inline mention node. */
export const MENTION_NODE_NAME = "mention";

const RAW_BLOCK_PLACEHOLDER_PREFIX = "⟦raw:";
const RAW_BLOCK_PLACEHOLDER_REGEX = /⟦raw:(\d+)⟧/;

const SUPPORTED_MARKDOC_TYPES = new Set([
  "document",
  "paragraph",
  "inline",
  "text",
  "strong",
  "em",
  "link",
  "code",
  "list",
  "item",
  "heading",
  "blockquote",
  "hr",
  "fence",
]);

interface RawBlock {
  id: number;
  content: string;
}

const rawBlockSpec: NodeSpec = {
  group: "block",
  atom: true,
  selectable: true,
  attrs: {
    raw: { default: "" },
  },
  parseDOM: [
    {
      tag: "div[data-raw-block]",
      getAttrs: (dom) => ({
        raw: (dom as HTMLElement).getAttribute("data-raw-content") ?? "",
      }),
    },
  ],
  toDOM: (node) => [
    "div",
    {
      "data-raw-block": "true",
      "data-raw-content": node.attrs.raw,
      class: "pm-raw-block",
    },
    ["pre", { "aria-label": "Unsupported Markdoc block" }, node.attrs.raw],
  ],
};

/**
 * A mentioned teammate: one inline, uneditable chip showing "@Name".
 *
 * `id` is the user id the comment is submitted with. `name` is only what the
 * chip shows while editing: the stored comment keeps the id alone, and the
 * server decides whether the id may be mentioned at all.
 *
 * In an editor with mentions the chip serializes to a numbered placeholder,
 * not to a tag; anywhere else it is the plain text "@Name". See
 * {@link serializeEditorDocument}.
 */
const mentionSpec: NodeSpec = {
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  attrs: {
    id: { default: "" },
    name: { default: "" },
  },
  leafText: (node) => `@${node.attrs.name}`,
  parseDOM: [
    {
      tag: "span[data-mention-id]",
      getAttrs: (dom) => ({
        id: (dom as HTMLElement).getAttribute("data-mention-id") ?? "",
        name: (dom as HTMLElement).getAttribute("data-mention-name") ?? "",
      }),
    },
  ],
  toDOM: (node) => [
    "span",
    {
      "data-mention-id": node.attrs.id,
      "data-mention-name": node.attrs.name,
      class: MENTION_CHIP_CLASS,
    },
    `@${node.attrs.name}`,
  ],
};

/**
 * Serializer options of one serialize call. With `chips`, each chip writes a
 * marker that {@link serializeEditorDocument} later swaps for its placeholder
 * and its id is collected; without it, a chip is written as "@Name" text.
 */
type SerializeOptions = {
  tightLists: boolean;
  chips?: { marker: (index: number) => string; ids: string[] };
};

/** A numbered placeholder, exactly as the server reads it. */
const PLACEHOLDER = /@\[(\d{1,3})\]/g;

let cachedSchema: Schema | null = null;
const serializerCache = new WeakMap<Schema, MarkdownSerializer>();

function buildSchema(): Schema {
  const headingSpec = {
    ...basicSchema.spec.nodes.get("heading")!,
    attrs: { level: { default: 1 } },
    parseDOM: [
      { tag: "h1", attrs: { level: 1 } },
      { tag: "h2", attrs: { level: 2 } },
      { tag: "h3", attrs: { level: 3 } },
      { tag: "h4", attrs: { level: 4 } },
    ],
    toDOM(node: ProseMirrorNode) {
      const level = Math.min(Math.max(node.attrs.level, 1), 4);
      return ["h" + level, 0];
    },
  } satisfies NodeSpec;

  let nodes = basicSchema.spec.nodes;
  nodes = nodes.update("heading", headingSpec);
  nodes = addListNodes(nodes, "paragraph block*", "block");
  nodes = nodes.append({
    raw_block: rawBlockSpec,
    [MENTION_NODE_NAME]: mentionSpec,
  });

  return new Schema({ nodes, marks: basicSchema.spec.marks });
}

function getSerializer(schema: Schema): MarkdownSerializer {
  let serializer = serializerCache.get(schema);
  if (serializer) {
    return serializer;
  }

  serializer = new MarkdownSerializer(
    {
      ...defaultMarkdownSerializer.nodes,
      bullet_list(state, node) {
        state.renderList(node, "", () => "- ");
      },
      raw_block(state, node) {
        state.ensureNewLine();
        state.write(node.attrs.raw ?? "");
        state.closeBlock(node);
      },
      [MENTION_NODE_NAME](state, node) {
        const { chips } = state.options as unknown as SerializeOptions;
        if (!chips) {
          // No mentions here: the chip is the text it shows.
          state.text(`@${node.attrs.name}`);
          return;
        }
        // Written raw, never through `state.text`: escaping would break it.
        state.write(chips.marker(chips.ids.length));
        chips.ids.push(String(node.attrs.id ?? ""));
      },
    },
    defaultMarkdownSerializer.marks
  );

  serializerCache.set(schema, serializer);
  return serializer;
}

function createMarkdownParser(
  schema: Schema,
  _rawBlocks: RawBlock[]
): MarkdownParser {
  const tokenizer = new MarkdownIt("commonmark", {
    html: false,
    breaks: false,
  });
  const tokens = {
    ...defaultMarkdownParser.tokens,
  } satisfies MarkdownParser["tokens"];

  return new MarkdownParser(schema, tokenizer as any, tokens as any);
}

interface RawSegment {
  start: number;
  end: number;
  content: string;
}

function computeLineOffsets(markdoc: string): number[] {
  const offsets: number[] = [0];
  for (let index = 0; index < markdoc.length; index += 1) {
    if (markdoc[index] === "\n") {
      offsets.push(index + 1);
    }
  }
  offsets.push(markdoc.length);
  return offsets;
}

function toSegments(markdoc: string): RawSegment[] {
  const ast = Markdoc.parse(markdoc);
  const offsets = computeLineOffsets(markdoc);
  const segments: RawSegment[] = [];

  function visit(node: any) {
    if (!node) {
      return;
    }

    if (!SUPPORTED_MARKDOC_TYPES.has(node.type) && node.inline === false) {
      const lines: number[] = Array.isArray(node.lines) ? node.lines : [];
      if (lines.length > 0) {
        const startLine = Math.min(...lines);
        const endLine = Math.max(...lines);
        const start = offsets[Math.max(startLine, 0)] ?? 0;
        const end = offsets[Math.max(endLine, 0)] ?? markdoc.length;
        const content = markdoc.slice(start, end);
        segments.push({ start, end, content });
        return;
      }
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  }

  visit(ast);
  segments.sort((a, b) => a.start - b.start);

  const deduped: RawSegment[] = [];
  let lastEnd = -1;
  for (const segment of segments) {
    if (segment.start >= lastEnd) {
      deduped.push(segment);
      lastEnd = segment.end;
    }
  }

  return deduped;
}

function normalizeRawBlocks(markdoc: string): {
  text: string;
  rawBlocks: RawBlock[];
} {
  const segments = toSegments(markdoc);
  if (segments.length === 0) {
    return { text: markdoc, rawBlocks: [] };
  }

  const rawBlocks: RawBlock[] = [];
  let cursor = 0;
  let normalized = "";

  segments.forEach((segment) => {
    if (segment.start < cursor) {
      return;
    }

    const id = rawBlocks.length;
    rawBlocks.push({ id, content: segment.content });
    normalized += markdoc.slice(cursor, segment.start);
    if (normalized.length > 0 && !normalized.endsWith("\n")) {
      normalized += "\n";
    }
    const trailingMatch = segment.content.match(/\n*$/);
    const trailingNewlines = trailingMatch ? trailingMatch[0].length : 0;
    const requiredTrailing = trailingNewlines >= 2 ? trailingNewlines : 2;
    const placeholder = `${RAW_BLOCK_PLACEHOLDER_PREFIX}${id}⟧`;
    normalized += `${placeholder}${"\n".repeat(requiredTrailing)}`;
    cursor = segment.end;
  });

  normalized += markdoc.slice(cursor);

  return { text: normalized, rawBlocks };
}

function replaceRawPlaceholders(
  node: ProseMirrorNode,
  schema: Schema,
  rawBlocks: RawBlock[]
): ProseMirrorNode {
  let changed = false;
  const children: ProseMirrorNode[] = [];

  node.forEach((child) => {
    let nextNode = child;

    if (child.type.name === "paragraph" && child.childCount === 1) {
      const first = child.child(0);
      const text = first.isText ? first.text?.trim() : undefined;
      const match = text ? text.match(RAW_BLOCK_PLACEHOLDER_REGEX) : null;
      if (match) {
        const index = Number.parseInt(match[1], 10);
        const raw = rawBlocks[index]?.content ?? "";
        nextNode = schema.nodes.raw_block.create({ raw });
        changed = true;
        children.push(nextNode);
        return;
      }
    }

    const replacedChild = replaceRawPlaceholders(child, schema, rawBlocks);
    if (replacedChild !== child) {
      nextNode = replacedChild;
      changed = true;
    }
    children.push(nextNode);
  });

  if (!changed) {
    return node;
  }

  return node.copy(Fragment.from(children));
}

export function createEditorSchema(): Schema {
  if (!cachedSchema) {
    cachedSchema = buildSchema();
  }
  return cachedSchema;
}

export function parseMarkdoc(markdoc: string, schema: Schema): ProseMirrorNode {
  const { text, rawBlocks } = normalizeRawBlocks(markdoc);
  const parser = createMarkdownParser(schema, rawBlocks);
  const doc = parser.parse(text);
  return replaceRawPlaceholders(doc, schema, rawBlocks);
}

/**
 * Serializes an editor document to Markdown, with every mention chip written
 * as the plain text "@Name". For an editor without mentions, and for any
 * caller that does not submit mention ids.
 *
 * @param doc - The editor document
 * @param schema - The editor schema
 * @returns The Markdown text, ending in a newline
 */
export function serializeMarkdoc(doc: ProseMirrorNode, schema: Schema): string {
  const output = getSerializer(schema).serialize(doc, {
    tightLists: true,
  } satisfies SerializeOptions);
  return output.endsWith("\n") ? output : `${output}\n`;
}

/** The text a form with mentions submits, and the id list sent beside it. */
export type SerializedEditorDocument = {
  /** The Markdown text, ending in a newline. */
  text: string;
  /**
   * Entry `n` is the user id the placeholder `@[n]` in `text` stands for. An
   * empty string is a number left unused because the text already holds
   * `@[n]` as typed text, so that text stays text.
   */
  mentionUserIds: string[];
};

/**
 * Serializes an editor document for a form that submits mentions.
 *
 * A mention chip becomes a numbered placeholder, `@[0]`, `@[1]`, in document
 * order, and its user id goes in `mentionUserIds` at that number. Chips for
 * the same id share one number, so the list grows with the people mentioned,
 * not with how often each is mentioned, and stays within the entry limit the
 * server puts on it. The server swaps a placeholder for a mention tag only
 * for an id the author may mention.
 *
 * Text the person typed can never stand for a chip. Typed text in a
 * paragraph is escaped (`@\[0\]`), but code is written as typed, so a code
 * block can hold a literal `@[0]`. Every number that appears as typed text,
 * before or after the server strips Markdoc delimiters, is skipped: no chip
 * gets it, and its entry stays empty, so the server leaves that text alone.
 *
 * @param doc - The editor document
 * @param schema - The editor schema
 * @returns The text and the id list to submit together
 */
export function serializeEditorDocument(
  doc: ProseMirrorNode,
  schema: Schema
): SerializedEditorDocument {
  const serializer = getSerializer(schema);
  // A marker no typed text holds: it carries a fresh random token, and the
  // output is checked to hold exactly one marker per chip.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const token = generateClientId().replace(/-/g, "");
    const marker = (index: number) => `\u2063${token}:${index}\u2063`;
    const markerPattern = new RegExp(`\u2063${token}:(\\d+)\u2063`, "g");
    const ids: string[] = [];
    const options: SerializeOptions = {
      tightLists: true,
      chips: { marker, ids },
    };
    // The serializer hands its options to every node writer untouched.
    const raw = serializer.serialize(doc, options as { tightLists: boolean });
    if ((raw.match(markerPattern) ?? []).length !== ids.length) continue;

    // Numbers the person typed, read as the server reads the text.
    const typedText = raw.replace(markerPattern, " ");
    const typed = new Set<number>();
    for (const source of [typedText, stripMarkdocDelimiters(typedText)]) {
      for (const match of source.matchAll(PLACEHOLDER)) {
        typed.add(Number(match[1]));
      }
    }

    // Each id, in order of its first chip, takes the lowest number nobody
    // typed; a later chip for the same id reuses that number.
    const numbers: number[] = [];
    const numberOfId = new Map<string, number>();
    let next = 0;
    for (const id of ids) {
      let number = numberOfId.get(id);
      if (number === undefined) {
        while (typed.has(next)) next += 1;
        number = next;
        next += 1;
        numberOfId.set(id, number);
      }
      numbers.push(number);
    }
    const mentionUserIds: string[] = Array.from(
      { length: numbers.length ? Math.max(...numbers) + 1 : 0 },
      () => ""
    );
    numbers.forEach((number, index) => {
      mentionUserIds[number] = ids[index];
    });

    const text = raw.replace(
      markerPattern,
      (_marker, index: string) => `@[${numbers[Number(index)]}]`
    );
    return {
      text: text.endsWith("\n") ? text : `${text}\n`,
      mentionUserIds,
    };
  }
  // Practically unreachable: fall back to text chips that mention nobody.
  return { text: serializeMarkdoc(doc, schema), mentionUserIds: [] };
}

/**
 * The user id of every mention chip in a document, one per chip, in document
 * order: who the document mentions. The numbers a submission uses come from
 * {@link serializeEditorDocument}.
 *
 * @param doc - The editor document
 * @returns The mentioned user ids, repeats included
 */
export function collectMentionUserIds(doc: ProseMirrorNode): string[] {
  const ids: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === MENTION_NODE_NAME) {
      ids.push(String(node.attrs.id ?? ""));
    }
  });
  return ids;
}

/**
 * Turns mention chips in pasted or dropped content into the plain text they
 * show, "@Name", unless `keep` says the chip may stay. An editor without
 * mentions keeps none; the booking editor keeps only people its picker
 * offers. A chip copied from elsewhere would otherwise reach the server as a
 * placeholder it refuses and be stored as `@[0]`.
 *
 * @param fragment - The pasted content
 * @param schema - The editor schema
 * @param keep - Whether a chip for this user id stays a chip
 * @returns The content, unchanged when it holds no chip to turn
 */
export function flattenMentionChips(
  fragment: Fragment,
  schema: Schema,
  keep: (userId: string) => boolean
): Fragment {
  let changed = false;
  const children: ProseMirrorNode[] = [];
  fragment.forEach((node) => {
    if (node.type.name === MENTION_NODE_NAME) {
      if (keep(String(node.attrs.id ?? ""))) {
        children.push(node);
      } else {
        changed = true;
        children.push(schema.text(`@${node.attrs.name}`, node.marks));
      }
      return;
    }
    const content = flattenMentionChips(node.content, schema, keep);
    if (content !== node.content) {
      changed = true;
      children.push(node.copy(content));
    } else {
      children.push(node);
    }
  });
  return changed ? Fragment.from(children) : fragment;
}

/**
 * Whether content holds a mention chip anywhere, at any depth.
 *
 * @param fragment - The content to look through, such as a pasted slice's
 * @returns `true` when at least one chip is in it
 */
export function fragmentHasMention(fragment: Fragment): boolean {
  let found = false;
  fragment.descendants((node) => {
    if (found) return false;
    if (node.type.name === MENTION_NODE_NAME) found = true;
    return !found;
  });
  return found;
}

export function countRawBlocks(doc: ProseMirrorNode): number {
  let count = 0;
  doc.descendants((node) => {
    if (node.type.name === "raw_block") {
      count += 1;
    }
  });
  return count;
}
