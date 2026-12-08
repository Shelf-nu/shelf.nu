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
import { describe, expect, it } from "vitest";
import { buildNoteContentWithMentions } from "~/utils/mention-markdoc";
import {
  MENTION_NODE_NAME,
  collectMentionUserIds,
  createEditorSchema,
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

/** What the server stores for an editor document, as it would be submitted. */
function stored(document: ProseMirrorNode, allowedUserIds = [ALICE, BOB]) {
  const mentionUserIds = collectMentionUserIds(document);
  return buildNoteContentWithMentions({
    content: serializeMarkdoc(document, schema),
    mentionUserIds,
    allowedUserIds,
  });
}

/** The ids of every `mention` tag the parser finds. */
const mentionIdsIn = (content: string) =>
  [...Markdoc.parse(content).walk()]
    .filter((node) => node.type === "tag" && node.tag === "mention")
    .map((node) => node.attributes.id as string);

describe("mention chips in the editor", () => {
  it("writes each chip as a numbered placeholder, in document order", () => {
    const document = doc(
      [text("hi "), chip(ALICE, "Alice"), text(" and "), chip(BOB, "Bob")],
      [chip(ALICE, "Alice"), text(" again")]
    );

    expect(serializeMarkdoc(document, schema).trim()).toBe(
      "hi @[0] and @[1]\n\n@[2] again"
    );
    expect(collectMentionUserIds(document)).toEqual([ALICE, BOB, ALICE]);
  });

  it("numbers from zero again on every serialize", () => {
    const document = doc([chip(ALICE, "Alice")]);

    serializeMarkdoc(document, schema);

    expect(serializeMarkdoc(document, schema).trim()).toBe("@[0]");
  });

  it("never writes the name or the id into the text", () => {
    const content = serializeMarkdoc(
      doc([chip(ALICE, 'Alice {% mention id="x" /%}')]),
      schema
    );

    expect(content.trim()).toBe("@[0]");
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
