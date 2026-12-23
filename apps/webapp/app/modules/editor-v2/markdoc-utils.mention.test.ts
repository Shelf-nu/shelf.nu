/**
 * Tests for how the editor submits mentions: a chip becomes a numbered
 * placeholder next to a list of user ids, and nothing a person can type
 * becomes one.
 *
 * The forgery cases run the editor's output through the server's own builder
 * and assert on the parsed Markdoc tree: a mention exists only if the parser
 * finds a `mention` tag.
 *
 * @see {@link file://./markdoc-utils.ts}
 * @see {@link file://../../utils/mention-markdoc.ts}
 */
import Markdoc from "@markdoc/markdoc";
import type { Node as ProseMirrorNode } from "prosemirror-model";
import { Fragment } from "prosemirror-model";
import { describe, expect, it } from "vitest";
import {
  buildNoteContentWithMentions,
  MAX_MENTION_TAGS_PER_NOTE,
} from "~/utils/mention-markdoc";
import {
  MENTION_NODE_NAME,
  collectMentionUserIds,
  createEditorSchema,
  flattenMentionChips,
  serializeEditorDocument,
  serializeMarkdoc,
} from "./markdoc-utils";

// @vitest-environment node

const ALICE = "5f0c8a52-3d0e-4a53-9a4e-1f6c2f1f8a01";
const BOB = "clx9z3k2p0001abcd1234efgh";

const schema = createEditorSchema();
const chip = (id: string, name: string) =>
  schema.nodes[MENTION_NODE_NAME].create({ id, name });
const text = (value: string) => schema.text(value);
const doc = (...paragraphs: (ProseMirrorNode | ProseMirrorNode[])[]) =>
  schema.node(
    "doc",
    null,
    paragraphs.map((content) => schema.node("paragraph", null, content))
  );

/**
 * What the server stores for an editor document, as it would be submitted.
 * Fails the test when the server would refuse it.
 */
function stored(document: ProseMirrorNode, allowedUserIds = [ALICE, BOB]) {
  const { text, mentionUserIds } = serializeEditorDocument(document, schema);
  const result = buildNoteContentWithMentions({
    content: text,
    mentionUserIds,
    allowedUserIds,
  });
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result;
}

/** The text an editor with mentions submits for a document. */
const submitted = (document: ProseMirrorNode) =>
  serializeEditorDocument(document, schema).text.trim();

/** A code block holding `code`. */
const codeBlock = (code: string) =>
  schema.node("code_block", null, code ? [schema.text(code)] : []);

/** The ids of every `mention` tag the parser finds. */
const mentionIdsIn = (content: string) =>
  [...Markdoc.parse(content).walk()]
    .filter((node) => node.type === "tag" && node.tag === "mention")
    .map((node) => node.attributes.id as string);

describe("mention chips in the editor", () => {
  it("writes each chip as a numbered placeholder, one number per person, in document order", () => {
    const document = doc(
      [text("hi "), chip(ALICE, "Alice"), text(" and "), chip(BOB, "Bob")],
      [chip(ALICE, "Alice"), text(" again")]
    );

    expect(serializeEditorDocument(document, schema)).toEqual({
      text: "hi @[0] and @[1]\n\n@[0] again\n",
      mentionUserIds: [ALICE, BOB],
    });
    expect(collectMentionUserIds(document)).toEqual([ALICE, BOB, ALICE]);
  });

  it("submits one entry for a person mentioned many times, and stores every chip as a tag up to the cap", () => {
    // 150 chips is past the 100 entries the server accepts in the id list.
    const chips = Array.from({ length: 150 }, () => [
      chip(ALICE, "Alice"),
      text(" "),
    ]).flat();
    const document = doc(chips);

    expect(serializeEditorDocument(document, schema).mentionUserIds).toEqual([
      ALICE,
    ]);

    // As many chips as a comment may hold are each stored as a tag.
    const atCap = doc(
      Array.from({ length: MAX_MENTION_TAGS_PER_NOTE }, () => [
        chip(ALICE, "Alice"),
        text(" "),
      ]).flat()
    );
    const result = stored(atCap);
    expect(result.mentionedUserIds).toEqual([ALICE]);
    expect(result.content.match(/{% mention /g)).toHaveLength(
      MAX_MENTION_TAGS_PER_NOTE
    );
  });

  it("numbers from zero again on every serialize", () => {
    const document = doc([chip(ALICE, "Alice")]);

    serializeEditorDocument(document, schema);

    expect(submitted(document)).toBe("@[0]");
  });

  it("never writes the name or the id into the text", () => {
    const content = submitted(
      doc([chip(ALICE, 'Alice {% mention id="x" /%}')])
    );

    expect(content).toBe("@[0]");
  });

  it("round-trips through the server into one mention tag per chip", () => {
    const result = stored(doc([text("ask "), chip(ALICE, "Alice")]));

    expect(mentionIdsIn(result.content)).toEqual([ALICE]);
    expect(result.mentionedUserIds).toEqual([ALICE]);
  });

  it("keeps a typed placeholder as text, even next to a real chip", () => {
    // The author typed "@[0]" by hand and then picked Bob. Only the chip is a
    // mention: the typed text must not take Bob's slot or anyone else's.
    const result = stored(doc([text("@[0] and "), chip(BOB, "Bob")]));

    expect(mentionIdsIn(result.content)).toEqual([BOB]);
    expect(result.mentionedUserIds).toEqual([BOB]);
  });

  it("keeps a typed placeholder as text when nobody was picked", () => {
    const result = stored(doc([text("see @[0] and @[1]")]));

    expect(mentionIdsIn(result.content)).toEqual([]);
    expect(result.mentionedUserIds).toEqual([]);
  });

  it("keeps a typed placeholder in a code block as text, next to a chip", () => {
    // Code is written as typed, so the block holds a literal "@[0]". The chip
    // must not take number 0, or the typed text would mention Alice too.
    const document = schema.node("doc", null, [
      codeBlock("@[0]"),
      schema.node("paragraph", null, [text("ask "), chip(ALICE, "Alice")]),
    ]);

    const { text: content, mentionUserIds } = serializeEditorDocument(
      document,
      schema
    );
    expect(content).toBe("```\n@[0]\n```\n\nask @[1]\n");
    expect(mentionUserIds).toEqual(["", ALICE]);

    const result = stored(document);
    expect(mentionIdsIn(result.content)).toEqual([ALICE]);
    expect(result.mentionedUserIds).toEqual([ALICE]);
    expect(result.content).toContain("```\n@[0]\n```");
  });

  it("keeps a typed placeholder in inline code as text", () => {
    const document = doc([
      schema.text("@[0]", [schema.marks.code.create()]),
      text(" "),
      chip(BOB, "Bob"),
    ]);

    expect(mentionIdsIn(stored(document).content)).toEqual([BOB]);
  });

  it("skips a number that only appears once the server strips Markdoc delimiters", () => {
    const document = schema.node("doc", null, [
      codeBlock("@[{%%}0]"),
      schema.node("paragraph", null, [chip(ALICE, "Alice")]),
    ]);

    expect(serializeEditorDocument(document, schema).mentionUserIds).toEqual([
      "",
      ALICE,
    ]);
    expect(mentionIdsIn(stored(document).content)).toEqual([ALICE]);
  });

  it("keeps a typed mention tag as text", () => {
    const result = stored(doc([text(`{% mention id="${ALICE}" /%}`)]));

    expect(mentionIdsIn(result.content)).toEqual([]);
    expect(result.mentionedUserIds).toEqual([]);
  });

  it("is one uneditable inline node that carries the user id in the DOM", () => {
    const spec = schema.nodes[MENTION_NODE_NAME].spec;

    expect(spec.inline).toBe(true);
    expect(spec.atom).toBe(true);
    expect(spec.toDOM?.(chip(ALICE, "Alice"))).toEqual([
      "span",
      expect.objectContaining({
        "data-mention-id": ALICE,
        "data-mention-name": "Alice",
      }),
      "@Alice",
    ]);
  });
});

describe("chips outside an editor with mentions", () => {
  it("writes a chip as the plain text it shows", () => {
    expect(
      serializeMarkdoc(doc([text("hi "), chip(ALICE, "Alice")]), schema).trim()
    ).toBe("hi @Alice");
  });

  it("turns a pasted chip into text unless it may stay a chip", () => {
    const pasted = Fragment.from(
      schema.node("paragraph", null, [chip(ALICE, "Alice"), chip(BOB, "Bob")])
    );

    const result = flattenMentionChips(pasted, schema, (id) => id === BOB);

    const nodes: string[] = [];
    result.forEach((paragraph) =>
      paragraph.forEach((node) =>
        nodes.push(node.isText ? `text:${node.text}` : node.attrs.id)
      )
    );
    expect(nodes).toEqual(["text:@Alice", BOB]);
  });

  it("returns pasted content without chips unchanged", () => {
    const pasted = Fragment.from(schema.node("paragraph", null, [text("hi")]));

    expect(flattenMentionChips(pasted, schema, () => false)).toBe(pasted);
  });
});
