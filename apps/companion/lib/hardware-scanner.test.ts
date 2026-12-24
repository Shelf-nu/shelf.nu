/**
 * Tests for hardware scans: how typed codes become whole codes, how they reach
 * the scan handler (in order, one at a time, held while the screen is busy,
 * double sends dropped), and when the hidden field takes focus back.
 *
 * @see {@link file://./hardware-scanner.ts}
 */
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import * as hw from "./hardware-scanner";

/** Lets pending promise callbacks run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A scan handler whose lookups finish only when the test says so. */
function slowHandler() {
  const calls: string[] = [];
  const finishers: (() => void)[] = [];
  return {
    calls,
    submit: (code: string) => {
      calls.push(code);
      return new Promise<void>((resolve) => finishers.push(resolve));
    },
    finishNext: async () => {
      finishers.shift()?.();
      await settle();
    },
  };
}

describe("createKeystrokeCollector", () => {
  /**
   * A collector on a field that follows React Native: it reports its whole
   * text, and `restore` puts back what an ignored clear left in it. Events
   * happen now unless a test gives them another time.
   */
  function rig(t: TestContext, os: "ios" | "android" = "android") {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
    const codes: string[] = [];
    const times: { startedAt: number; endedAt: number }[] = [];
    let cuts = 0;
    let clears = 0;
    let text = "";
    const collector = hw.createKeystrokeCollector({
      onCode: (code, at) => {
        codes.push(code);
        times.push(at);
      },
      onCut: () => {
        cuts += 1;
      },
      clearField: () => {
        clears += 1;
        text = "";
      },
      keysFollowEnter: os === "android",
      now: () => Date.now(),
    });
    const r = {
      collector,
      codes,
      times,
      cuts: () => cuts,
      clears: () => clears,
      wait(ms: number) {
        for (let i = 0; i < ms; i += 1) t.mock.timers.tick(1);
      },
      /** Inserts text in one change. */
      insert(chars: string, at = Date.now()) {
        text += chars;
        collector.change(text, at);
      },
      /** Puts text back that an ignored clear left in the field. */
      restore(chars: string) {
        text = chars;
      },
      enter: (at = Date.now()) => collector.submit(at),
      /** Types a label key by key, 20 ms apart, without an Enter. */
      type(label: string) {
        for (const char of label) {
          r.insert(char);
          r.wait(20);
        }
      },
    };
    return r;
  }

  it("takes a code at its Enter on iOS, with the times of its keys", (t) => {
    const r = rig(t, "ios");
    r.type("AB1");
    r.enter();
    assert.deepEqual(r.codes, ["AB1"]);
    assert.deepEqual(r.times, [{ startedAt: 10_000, endedAt: 10_060 }]);
    assert.equal(r.collector.holdsCode(), false);
  });

  it("waits for a label's last keys after Enter on Android", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.enter();
    r.wait(hw.LABEL_JOINED_MS - 1);
    r.insert("123");
    assert.equal(r.collector.holdsCode(), true);
    r.wait(hw.KEYSTROKE_SETTLE_MS);
    assert.deepEqual(r.codes, []);
    r.wait(1);
    assert.deepEqual(r.codes, ["ABC123"]);
    assert.deepEqual(r.times, [{ startedAt: 10_000, endedAt: 10_000 }]);
    assert.equal(r.cuts(), 0);
  });

  it("ends a label at its Enter when keys go on longer than the wait", (t) => {
    const r = rig(t);
    r.insert("FIRST");
    r.enter();
    r.wait(hw.LABEL_JOINED_MS);
    r.type("SECOND");
    // The sixth key came 200 ms after the Enter.
    assert.deepEqual(r.codes, ["FIRST"]);
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["FIRST", "SECOND"]);
    assert.deepEqual(r.times[1], { startedAt: 10_100, endedAt: 10_220 });
    assert.equal(r.cuts(), 0);
  });

  it("ends a label at its Enter when a second Enter follows", (t) => {
    const r = rig(t);
    r.insert("FIRST");
    r.enter();
    r.wait(hw.LABEL_JOINED_MS);
    r.insert("SECOND");
    r.enter();
    assert.deepEqual(r.codes, ["FIRST"]);
  });

  it("refuses both labels when the second starts too soon to tell", (t) => {
    const r = rig(t);
    r.insert("FIRST");
    r.enter();
    r.wait(hw.LABEL_JOINED_MS - 1);
    r.insert("SECOND");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1, "one message for both");
    r.wait(300);
    r.insert("THIRD");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["THIRD"]);
  });

  it("knows the next label by its start, however soon it comes", (t) => {
    const r = rig(t);
    r.insert("LABEL-000-1");
    r.enter();
    r.insert("LABEL-000-2");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["LABEL-000-1", "LABEL-000-2"]);
  });

  it("does not compare starts with a text that is not a whole label", (t) => {
    const r = rig(t);
    // Each label's last key comes after its Enter, then the next label soon.
    for (const last of ["Z", "Z", "Z22"]) {
      r.insert("LABEL-000");
      r.enter();
      r.wait(50);
      r.insert(last);
      r.wait(hw.LABEL_JOINED_MS);
    }
    r.wait(hw.KEYSTROKE_SETTLE_MS);
    assert.deepEqual(r.codes, []);
    assert.equal(r.collector.holdsCode(), false);
  });

  it("takes only a full match of the start for the next label", (t) => {
    const r = rig(t);
    // Seven characters repeat; a label's own end could do that.
    r.insert("1111111");
    r.enter();
    r.insert("1111111");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
  });

  it("refuses when keys after an Enter pause: last keys, then a label", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.enter();
    r.wait(50);
    r.insert("123");
    r.wait(hw.LABEL_JOINED_MS);
    r.insert("XY");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
  });

  it("refuses when keys after an Enter pause and then stop", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.enter();
    r.wait(50);
    r.insert("123");
    r.wait(hw.LABEL_JOINED_MS);
    r.insert("XY");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
  });

  it("refuses when a next label starts and stops within the wait", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.enter();
    r.wait(hw.LABEL_JOINED_MS);
    r.insert("DE");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
    // The rest of that label still belongs to it.
    r.wait(200);
    r.insert("F");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
  });

  for (const [pause, codes] of [
    [hw.LABEL_JOINED_MS - 1, ["ABC1"]],
    [hw.LABEL_JOINED_MS, []],
  ] as const) {
    it(`judges last keys that come ${pause} ms after the others`, (t) => {
      const r = rig(t);
      r.insert("ABC");
      r.wait(50);
      r.enter();
      r.wait(pause - 50);
      r.insert("1");
      r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
      assert.deepEqual(r.codes, codes);
    });
  }

  it("refuses keys around an Enter with a pause between them", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.wait(150);
    r.enter();
    r.wait(hw.LABEL_JOINED_MS - 1);
    r.insert("1");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
  });

  it("refuses text whose Enter came too late, also when JS was busy", (t) => {
    const r = rig(t, "ios");
    r.insert("ABC");
    r.enter(Date.now() + hw.KEYSTROKE_STALE_MS);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
  });

  it("judges the wait by the keys' own times when JS was busy", (t) => {
    const r = rig(t);
    r.wait(2_000);
    // All handled at once: two whole labels, the first with late last keys.
    r.insert("ABC", 10_000);
    r.enter(10_000);
    r.insert("1", 10_060);
    r.insert("ABC", 10_060 + hw.KEYSTROKE_SETTLE_MS);
    r.enter(10_900);
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["ABC1", "ABC"]);
    assert.equal(r.cuts(), 0);
  });

  it("lets waiting keys go first when a due wait ends", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS);
    r.insert("1", 10_050);
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["ABC1"]);
  });

  it("takes a label that comes whole after its Enter, at any pace", (t) => {
    const r = rig(t);
    for (const [label, pause] of [
      ["AB-12", 300],
      ["XY-34", 1_000],
      ["CD-56", 2_000],
    ] as const) {
      r.enter();
      r.wait(5);
      r.insert(label);
      r.wait(pause);
    }
    assert.deepEqual(r.codes, ["AB-12", "XY-34", "CD-56"]);
    assert.equal(r.cuts(), 0);
  });

  it("waits for all of a label typed after its Enter", (t) => {
    const r = rig(t);
    r.enter();
    r.type("LONGER-THAN-THE-WAIT");
    r.wait(hw.KEYSTROKE_SETTLE_MS - 20);
    assert.deepEqual(r.codes, []);
    r.wait(1);
    assert.deepEqual(r.codes, ["LONGER-THAN-THE-WAIT"]);
    assert.equal(r.cuts(), 0);
  });

  it("ends nothing at an Enter with no text around it", (t) => {
    const r = rig(t);
    r.enter();
    r.wait(150);
    r.type("LABEL");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["LABEL"]);
    r.wait(2_000);
    r.enter();
    r.wait(150);
    // No Enter of its own, and too late to belong to that one.
    r.insert("ALONE");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["LABEL"]);
    r.wait(hw.KEYSTROKE_STALE_MS + 1);
    assert.equal(r.cuts(), 1);
  });

  it("takes a slow label with its own Enter after an earlier one", (t) => {
    const r = rig(t);
    r.enter();
    r.wait(150);
    r.insert("SL");
    r.wait(120);
    r.insert("OW");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["SLOW"]);
  });

  it("waits for last keys after an Enter that is sent twice", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.enter();
    r.wait(5);
    r.enter();
    r.wait(5);
    r.insert("1");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["ABC1"]);
  });

  it("counts from the newest Enter when several come before a label", (t) => {
    const r = rig(t);
    r.enter();
    r.wait(150);
    r.enter();
    r.wait(5);
    r.insert("LABEL");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["LABEL"]);
  });

  it("refuses two labels when an Enter may belong to either", (t) => {
    const r = rig(t);
    r.enter();
    r.insert("FIRST");
    r.wait(hw.LABEL_JOINED_MS);
    // The second label's Enter, before its keys.
    r.enter();
    r.wait(5);
    r.insert("SECOND");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
    r.wait(hw.KEYSTROKE_STALE_MS + hw.KEYSTROKE_SETTLE_MS);
    r.enter();
    r.insert("THIRD");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["THIRD"]);
  });

  it("does not join a label after its Enter to one before its Enter", (t) => {
    const r = rig(t);
    r.enter();
    r.insert("FIRST");
    r.wait(hw.LABEL_JOINED_MS);
    r.insert("SECOND");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
  });

  it("gives a later second Enter to the label that follows it", (t) => {
    const r = rig(t);
    r.insert("FIRST");
    r.enter();
    r.wait(hw.LABEL_JOINED_MS);
    r.enter();
    assert.deepEqual(r.codes, ["FIRST"]);
    r.wait(5);
    r.insert("SECOND");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["FIRST", "SECOND"]);
    assert.equal(r.cuts(), 0);
  });

  it("says so again when a refused text keeps the next label with it", (t) => {
    const r = rig(t);
    // Its last keys pause too long after its Enter: refused.
    r.insert("SAM-0");
    r.enter();
    r.wait(50);
    r.insert("0");
    r.wait(hw.LABEL_JOINED_MS);
    r.insert("02");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.equal(r.cuts(), 1);
    r.wait(200);
    r.type("AB-12");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 2, "AB-12 is lost with no message");
    r.type("CD-34");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["CD-34"]);
  });

  it("takes the labels after a refused one when Enter comes first", (t) => {
    const r = rig(t);
    r.insert("LABEL-000-1");
    // Its Enter never came; each of these comes before its own label.
    for (const last of ["2", "3", "4"]) {
      r.wait(700);
      r.enter();
      r.wait(5);
      r.insert(`LABEL-000-${last}`);
    }
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["LABEL-000-3", "LABEL-000-4"]);
    assert.equal(r.cuts(), 1);
  });

  it("does not take the rest of a cut label after its Enter", (t) => {
    const r = rig(t);
    r.collector.focused(Date.now());
    r.wait(60);
    r.enter();
    r.wait(50);
    r.insert("9");
    r.wait(hw.KEYSTROKE_STALE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
  });

  it("keeps a refused text refused when its Enter came first", (t) => {
    const r = rig(t);
    r.collector.focused(Date.now());
    r.enter();
    r.insert("REST");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
  });

  it("refuses a label with a pause in it, on both platforms", (t) => {
    const r = rig(t, "ios");
    r.type("AB");
    r.wait(hw.KEYSTROKE_SETTLE_MS - 20);
    r.type("CD");
    r.enter();
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
    r.type("AB");
    r.wait(hw.KEYSTROKE_SETTLE_MS - 21);
    r.type("CD");
    r.enter();
    assert.deepEqual(r.codes, ["ABCD"]);
  });

  it("counts an Enter that came before its label until the wait is over", (t) => {
    const r = rig(t);
    r.enter();
    assert.equal(r.collector.holdsCode(), true);
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.equal(r.collector.holdsCode(), false, "an Enter alone ends");
    assert.equal(r.cuts(), 0);
  });

  it("refuses text left without an Enter, once, and empties the field", (t) => {
    const r = rig(t);
    r.insert("STRAY");
    r.wait(hw.KEYSTROKE_STALE_MS);
    assert.equal(r.collector.holdsCode(), true);
    r.wait(1);
    assert.equal(r.cuts(), 1);
    assert.equal(r.clears(), 1);
    assert.equal(r.collector.holdsCode(), false);
    r.wait(5_000);
    assert.equal(r.cuts(), 1);
    assert.equal(r.clears(), 1);
  });

  it("does not add old text without an Enter to a label heard late", (t) => {
    const r = rig(t, "ios");
    r.wait(3_000);
    r.insert("OLD", 10_000);
    r.insert("NEW", 10_000 + hw.KEYSTROKE_STALE_MS);
    r.enter(12_000);
    assert.deepEqual(r.codes, ["NEW"]);
    assert.equal(r.cuts(), 1);
  });

  it("ignores an Enter with no text, and a second one", (t) => {
    const r = rig(t);
    r.enter();
    r.insert("ABC");
    r.enter();
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["ABC"]);
    assert.equal(r.cuts(), 0);
  });

  it("drops blank text without a message", (t) => {
    const r = rig(t);
    r.insert("  ");
    assert.equal(r.collector.holdsCode(), false);
    r.collector.cut();
    r.insert("  ");
    r.wait(hw.KEYSTROKE_STALE_MS + 1);
    assert.equal(r.cuts(), 0);
  });

  for (const mark of ["\n", "\r", "\r\n"]) {
    it(`ends codes at the line break ${JSON.stringify(mark)}`, (t) => {
      const r = rig(t);
      r.insert(`AAA${mark}BBB${mark}CC`);
      assert.deepEqual(r.codes, ["AAA", "BBB"]);
      r.insert(`C${mark}`);
      assert.deepEqual(r.codes, ["AAA", "BBB", "CCC"]);
      r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
      assert.equal(r.clears(), 1);
      assert.equal(r.cuts(), 0);
    });
  }

  it("takes an Enter and a line break after one label as one end", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.enter();
    r.insert("\n");
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["ABC"]);
  });

  it("does not join a label ended by a line break to one ended by Enter", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.enter();
    r.wait(hw.LABEL_JOINED_MS);
    r.insert("DEF\n");
    assert.deepEqual(r.codes, ["ABC", "DEF"]);
  });

  it("refuses text that starts right after the field took focus", (t) => {
    const r = rig(t, "ios");
    r.collector.focused(10_000);
    // Heard late: the key's own time counts.
    r.wait(400);
    r.insert("REST", 10_000 + hw.LABEL_JOINED_MS - 1);
    r.enter();
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
    r.collector.focused(11_000);
    r.insert("WHOLE", 11_000 + hw.LABEL_JOINED_MS);
    r.enter(11_200);
    assert.deepEqual(r.codes, ["WHOLE"]);
  });

  it("takes the label after a rest that was only its end mark", (t) => {
    const r = rig(t, "ios");
    r.collector.focused(10_000);
    r.insert("\n");
    r.insert("WHOLE\n");
    assert.deepEqual(r.codes, ["WHOLE"]);
    assert.equal(r.cuts(), 0);
  });

  it("takes the label after a rest that was only an Enter, on iOS", (t) => {
    for (const os of ["ios", "android"] as const) {
      const r = rig(t, os);
      r.collector.focused(10_000);
      r.enter();
      r.insert("WHOLE");
      r.enter();
      r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
      // On Android it may also be the end of the label that Enter overtook.
      assert.deepEqual(r.codes, os === "ios" ? ["WHOLE"] : []);
      assert.equal(r.cuts(), os === "ios" ? 0 : 1);
      t.mock.timers.reset();
    }
  });

  it("takes a whole label inserted together with a rest", (t) => {
    const r = rig(t);
    r.collector.focused(10_000);
    r.insert("REST\nWHOLE\n");
    assert.deepEqual(r.codes, ["WHOLE"]);
    assert.equal(r.cuts(), 1);
  });

  it("refuses a cut label and its rest, not the next one", (t) => {
    const r = rig(t, "ios");
    r.insert("HAL");
    r.collector.cut();
    assert.equal(r.cuts(), 1);
    assert.equal(r.clears(), 0, "a clear right after a change is ignored");
    r.wait(20);
    r.insert("F");
    r.enter();
    assert.deepEqual(r.codes, []);
    r.wait(hw.LABEL_JOINED_MS);
    r.insert("NEXT");
    r.enter();
    assert.deepEqual(r.codes, ["NEXT"]);
  });

  it("refuses a code cut while it waits after its Enter", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.enter();
    r.collector.cut();
    r.wait(5_000);
    assert.deepEqual(r.codes, []);
    assert.equal(r.cuts(), 1);
  });

  it("takes the next label whole after a cut during the wait", (t) => {
    const r = rig(t);
    r.insert("ABC");
    r.enter();
    r.collector.cut();
    r.wait(hw.LABEL_JOINED_MS);
    r.insert("LONGER");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["LONGER"]);
  });

  it("takes nothing while closed, and says so once", (t) => {
    const r = rig(t, "ios");
    r.collector.close();
    assert.equal(r.cuts(), 0);
    r.insert("LA");
    r.insert("TE");
    r.enter();
    assert.equal(r.collector.holdsCode(), false);
    assert.equal(r.cuts(), 1);
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.equal(r.clears(), 1);
    r.collector.open();
    r.wait(200);
    r.insert("NEXT");
    r.enter();
    assert.deepEqual(r.codes, ["NEXT"]);
  });

  it("empties the field between steady scans", (t) => {
    const r = rig(t);
    for (let press = 1; press <= 3; press += 1) {
      r.insert("ABC");
      r.enter();
      r.wait(1_000);
      assert.equal(r.clears(), press);
    }
  });

  it("reads all of a label when something else emptied the field", (t) => {
    const r = rig(t, "ios");
    r.insert("AAA");
    r.enter();
    r.restore("");
    r.insert("BBBB");
    r.enter();
    assert.deepEqual(r.codes, ["AAA", "BBBB"]);
  });

  it("reads past text that an ignored clear left in the field", (t) => {
    const r = rig(t, "ios");
    r.type("AAA");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.equal(r.clears(), 1);
    r.restore("AAA");
    // Typed: one more character after the old text.
    r.insert("B");
    r.insert("C");
    r.enter();
    assert.deepEqual(r.codes, ["AAA", "BC"]);
    assert.equal(r.cuts(), 0);
  });

  it("reads past old text when the key came before the clear", (t) => {
    const r = rig(t, "ios");
    r.insert("AAA");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    r.restore("AAA");
    r.insert("BBB", Date.now() - 1);
    r.enter();
    assert.deepEqual(r.codes, ["AAA", "BBB"]);
  });

  it("refuses an inserted label that may start with the old text", (t) => {
    const r = rig(t, "ios");
    r.insert("AB1");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    r.wait(hw.CLEAR_LANDS_MS - 1);
    r.insert("AB12");
    r.enter();
    assert.deepEqual(r.codes, ["AB1"]);
    assert.equal(r.cuts(), 1);
  });

  it("never reads the end of a label as a code after such a refusal", (t) => {
    const r = rig(t, "ios");
    r.insert("AB1");
    for (const label of ["AB12", "AB123"]) {
      r.enter();
      r.wait(hw.KEYSTROKE_SETTLE_MS + hw.CLEAR_LANDS_MS - 1);
      r.insert(label);
    }
    r.enter();
    assert.deepEqual(r.codes, ["AB1"]);
    assert.equal(r.cuts(), 2);
  });

  it("refuses it when only the last part of the old text was inserted", (t) => {
    const r = rig(t);
    r.insert("A");
    r.insert("1234");
    r.enter();
    r.wait(2 * hw.KEYSTROKE_SETTLE_MS + 2);
    assert.equal(r.clears(), 1);
    // The next label is the old one and one character more.
    r.insert("A12345");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    assert.deepEqual(r.codes, ["A1234"]);
    assert.equal(r.cuts(), 1);
  });

  it("refuses it after a label of one character too", (t) => {
    const r = rig(t, "ios");
    r.insert("7");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    r.insert("7123");
    r.enter();
    assert.deepEqual(r.codes, ["7"]);
    assert.equal(r.cuts(), 1);
  });

  it("refuses it one character longer than a label of one", (t) => {
    const r = rig(t, "ios");
    r.insert("7");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    r.insert("71");
    r.enter();
    assert.deepEqual(r.codes, ["7"]);
    assert.equal(r.cuts(), 1);
  });

  it("reads past old text when the field was stuck for a second", (t) => {
    const r = rig(t, "ios");
    r.type("AB1");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    r.wait(1_000);
    r.restore("AB1");
    r.type("CD2");
    r.enter();
    assert.deepEqual(r.codes, ["AB1", "CD2"]);
  });

  it("refuses it when the field lost focus after the clear", (t) => {
    const r = rig(t, "ios");
    r.insert("AB1");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    r.collector.cut();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    // Heard late: it was inserted just before.
    r.insert("AB12", Date.now() - 5);
    r.enter();
    assert.deepEqual(r.codes, ["AB1"]);
    assert.equal(r.cuts(), 1);
  });

  it("takes that label once the clear has surely landed", (t) => {
    const r = rig(t, "ios");
    r.insert("AB1");
    r.enter();
    r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    r.wait(hw.CLEAR_LANDS_MS);
    r.insert("AB12");
    r.enter();
    assert.deepEqual(r.codes, ["AB1", "AB12"]);
  });

  it("takes the same label again, inserted whole into the empty field", (t) => {
    const r = rig(t, "ios");
    for (let press = 0; press < 2; press += 1) {
      r.insert("AB1");
      r.enter();
      r.wait(hw.KEYSTROKE_SETTLE_MS + 1);
    }
    assert.deepEqual(r.codes, ["AB1", "AB1"]);
  });
});

describe("createHardwareScanQueue", () => {
  /** A queue with no settle pause and a fast retry, for tests. */
  function queueFor(
    submit: (code: string) => unknown,
    canSubmit: () => boolean = () => true,
    now?: () => number,
    showCut: () => void = () => {}
  ) {
    return hw.createHardwareScanQueue({
      submit,
      showCut,
      canSubmit,
      now,
      settleMs: 0,
      retryMs: 5,
    });
  }

  /** Waits long enough for the settle pause and a retry. */
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

  it("sends codes typed during a lookup after it, in order", async () => {
    const handler = slowHandler();
    const queue = queueFor(handler.submit);

    queue.push("A");
    queue.push("B");
    queue.push("C");
    await tick();
    assert.deepEqual(handler.calls, ["A"]);

    await handler.finishNext();
    await tick();
    assert.deepEqual(handler.calls, ["A", "B"]);
    await handler.finishNext();
    await tick();
    assert.deepEqual(handler.calls, ["A", "B", "C"]);
  });

  it("holds the next code while the last scan's sheet is open", async () => {
    // The lookup for A ends with a sheet open, the way a quantity asset's
    // count sheet opens: the screen only turns busy after A settles.
    let sheetOpen = false;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => {
        calls.push(code);
        if (code === "A") sheetOpen = true;
      },
      () => !sheetOpen
    );

    queue.push("A");
    queue.push("B");
    await tick();
    assert.deepEqual(calls, ["A"]);

    sheetOpen = false;
    await tick();
    assert.deepEqual(calls, ["A", "B"]);
  });

  it("pauses after a scan, so a sheet it opens in the next commit holds the next code", async () => {
    // The screen turns busy only after the lookup settled, in a later task
    // (React commits the sheet after the handler returns).
    let sheetOpen = false;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => {
        calls.push(code);
        if (code === "A") {
          setTimeout(() => {
            sheetOpen = true;
          }, 0);
        }
      },
      () => !sheetOpen
    );
    queue.push("A");
    queue.push("B");
    await tick();
    assert.deepEqual(calls, ["A"]);
    queue.dispose();
  });

  it("waits while the screen is busy and sends once it is free", async () => {
    let busy = true;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      () => !busy
    );

    queue.push("A");
    await tick();
    assert.deepEqual(calls, []);

    busy = false;
    queue.wake();
    await tick();
    assert.deepEqual(calls, ["A"]);
  });

  it("drops the same code sent twice within the repeat window", async () => {
    let clock = 1_000;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      undefined,
      () => clock
    );

    queue.push("A");
    clock += hw.HARDWARE_REPEAT_MS - 1;
    queue.push("A");
    await tick();
    assert.deepEqual(calls, ["A"]);
  });

  it("sends the same code again on a second trigger press", async () => {
    let clock = 1_000;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      undefined,
      () => clock
    );

    queue.push("A");
    clock += hw.HARDWARE_REPEAT_MS;
    queue.push("A");
    await tick();
    assert.deepEqual(calls, ["A", "A"]);
  });

  it("trims codes and ignores blank ones", async () => {
    const calls: string[] = [];
    const queue = queueFor((code) => calls.push(code));

    queue.push("   ");
    queue.push("  SAM-0042 ");
    await tick();
    assert.deepEqual(calls, ["SAM-0042"]);
  });

  it("moves on to the next code when a lookup throws", async () => {
    const calls: string[] = [];
    const queue = queueFor((code) => {
      calls.push(code);
      if (code === "A") return Promise.reject(new Error("offline"));
      return undefined;
    });

    queue.push("A");
    queue.push("B");
    await tick();
    assert.deepEqual(calls, ["A", "B"]);
  });

  it("counts codes waiting and the one being looked up", async () => {
    const handler = slowHandler();
    const queue = queueFor(handler.submit);
    queue.push("A");
    queue.push("B");
    await tick();
    assert.equal(queue.backlog(), 2);

    await handler.finishNext();
    await tick();
    assert.equal(queue.backlog(), 1);
    await handler.finishNext();
    await tick();
    assert.equal(queue.backlog(), 0);
  });

  it("drops waiting codes once disposed", async () => {
    let busy = true;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      () => !busy
    );

    queue.push("A");
    queue.dispose();
    busy = false;
    queue.wake();
    await tick();
    assert.deepEqual(calls, []);
  });

  it("ignores codes handed over after it was disposed", async () => {
    // A catcher can unmount after the screen's queue; what it hands over then
    // may not run against the gone screen.
    const calls: string[] = [];
    const queue = queueFor((code) => calls.push(code));
    queue.dispose();
    queue.push("LATE");
    queue.wake();
    await tick();
    assert.deepEqual(calls, []);
    assert.equal(queue.backlog(), 0);
  });

  it("takes the same code again right after a switch", async () => {
    let t = 1_000;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      () => true,
      () => t
    );
    queue.push("X");
    await tick();
    queue.clear();
    t += 100;
    queue.push("X");
    await tick();
    assert.deepEqual(calls, ["X", "X"]);
  });

  it("judges double sends by when each press happened", async () => {
    // A press is sent twice when it starts right after the last one ended,
    // however long typing takes and whenever both are handed over.
    const calls: string[] = [];
    const queue = queueFor((code) => calls.push(code));
    const end = 1_700 + hw.HARDWARE_REPEAT_MS;
    queue.push("SAME", { startedAt: 1_000, endedAt: 1_700 });
    queue.push("SAME", { startedAt: end - 1, endedAt: 5_000 });
    queue.push("NEXT", { startedAt: 6_000, endedAt: 6_700 });
    queue.push("NEXT", {
      startedAt: 6_700 + hw.HARDWARE_REPEAT_MS,
      endedAt: 7_900,
    });
    await tick();
    await tick();
    assert.deepEqual(calls, ["SAME", "NEXT", "NEXT"]);
  });

  it("tells about refused labels in their turn, once in a row", async () => {
    let busy = true;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      () => !busy,
      undefined,
      () => calls.push("CUT")
    );
    queue.push("A");
    queue.pushCut();
    queue.pushCut();
    queue.push("B");
    queue.pushCut();
    assert.equal(queue.backlog(), 4);
    busy = false;
    queue.wake();
    await tick();
    await tick();
    assert.deepEqual(calls, ["A", "CUT", "B", "CUT"]);
    queue.pushCut();
    queue.dispose();
    queue.pushCut();
    assert.equal(queue.backlog(), 0);
  });

  it("does not keep retrying while the screen is inactive", async () => {
    let active = false;
    let checks = 0;
    const calls: string[] = [];
    const queue = hw.createHardwareScanQueue({
      submit: (code) => calls.push(code),
      showCut: () => {},
      canSubmit: () => {
        checks += 1;
        return true;
      },
      isActive: () => active,
      settleMs: 0,
      retryMs: 5,
    });
    queue.push("A");
    await tick();
    assert.equal(checks, 0, "no checks while inactive");
    assert.deepEqual(calls, []);
    active = true;
    queue.wake();
    await tick();
    assert.deepEqual(calls, ["A"]);
  });

  it("counts a code still settling in a source, until it unregisters", () => {
    const queue = queueFor(
      () => new Promise(() => {}),
      () => false
    );
    let settling = false;
    const unregister = queue.registerSource(() => settling);
    assert.equal(queue.backlog(), 0);
    settling = true;
    assert.equal(queue.backlog(), 1);
    queue.push("WAITS");
    assert.equal(queue.backlog(), 2);
    unregister();
    assert.equal(queue.backlog(), 1);
    queue.dispose();
  });

  it("drops waiting codes on a switch and takes new ones after", async () => {
    // A workspace or action switch: a code typed before it must not run in
    // the new context, and the queue keeps working for the next press.
    let busy = true;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      () => !busy
    );

    queue.push("OLD");
    queue.clear();
    assert.equal(queue.backlog(), 0);
    busy = false;
    queue.push("NEW");
    await tick();
    assert.deepEqual(calls, ["NEW"]);
  });
});

describe("createTouchSignal", () => {
  it("says a blur came from a touch only right after one", () => {
    let t = 0;
    const touches = hw.createTouchSignal(() => t);
    assert.equal(touches.recentlyTouched(), false);
    touches.touched();
    t = hw.TOUCH_BLUR_WINDOW_MS - 1;
    assert.equal(touches.recentlyTouched(), true);
    t = hw.TOUCH_BLUR_WINDOW_MS;
    assert.equal(touches.recentlyTouched(), false);
  });

  it("tells subscribers about each touch until they unsubscribe", () => {
    const touches = hw.createTouchSignal();
    let seen = 0;
    const off = touches.subscribe(() => {
      seen += 1;
    });
    touches.touched();
    off();
    touches.touched();
    assert.equal(seen, 1);
  });
});

describe("createFocusKeeper", () => {
  /** A keeper whose deferred reclaims run when the test flushes them. */
  function keeperRig() {
    const events: string[] = [];
    let pending: (() => void) | null = null;
    let otherFocused = false;
    const keeper = hw.createFocusKeeper({
      focus: () => events.push("focus"),
      blur: () => events.push("blur"),
      otherInputFocused: () => otherFocused,
      defer: (run) => {
        pending = run;
        return () => {
          pending = null;
        };
      },
    });
    return {
      keeper,
      events,
      flush: () => {
        const run = pending;
        pending = null;
        run?.();
      },
      setOtherFocused: (value: boolean) => {
        otherFocused = value;
      },
    };
  }

  it("focuses the field once the screen becomes active", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    assert.deepEqual(rig.events, []);
    rig.flush();
    assert.deepEqual(rig.events, ["focus"]);
  });

  it("starts the focus delay again when another reclaim comes in", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const events: string[] = [];
    const keeper = hw.createFocusKeeper({
      focus: () => events.push("focus"),
      blur: () => {},
      otherInputFocused: () => false,
      defer: (run) => {
        const timer = setTimeout(run, 100);
        return () => clearTimeout(timer);
      },
    });
    keeper.setActive(true);
    t.mock.timers.tick(60);
    keeper.reclaim();
    t.mock.timers.tick(60);
    assert.deepEqual(events, []);
    t.mock.timers.tick(40);
    assert.deepEqual(events, ["focus"]);
  });

  it("takes focus back after a blur that a touch caused", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();

    rig.keeper.blurred(true);
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "focus"]);
  });

  it("leaves focus on a button reached by keyboard navigation", () => {
    // A blur with no touch: Tab or the D-pad moved focus to a button. The
    // keeper parks, so Enter presses that button instead of a scan.
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();

    rig.keeper.blurred(false);
    rig.flush();
    rig.keeper.reclaim(); // e.g. a result card cleared meanwhile
    rig.flush();
    assert.deepEqual(rig.events, ["focus"]);

    // The next touch ends keyboard navigation and the field takes focus back.
    rig.keeper.touched();
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "focus"]);
  });

  it("is no longer parked once the field has focus again", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();
    rig.keeper.blurred(false);
    rig.keeper.focused();
    rig.keeper.reclaim();
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "focus"]);
  });

  it("is no longer parked after the screen comes back", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();
    rig.keeper.blurred(false);
    rig.keeper.setActive(false);
    rig.keeper.setActive(true);
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "blur", "focus"]);
  });

  it("leaves focus with a field the user is typing in", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.setOtherFocused(true);
    rig.flush();
    assert.deepEqual(rig.events, []);
  });

  it("lets go when a sheet opens and takes focus back when it closes", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();

    rig.keeper.setActive(false);
    rig.keeper.reclaim();
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "blur"]);

    rig.keeper.setActive(true);
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "blur", "focus"]);
  });

  it("drops a pending reclaim when the screen goes inactive first", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.keeper.setActive(false);
    rig.flush();
    assert.deepEqual(rig.events, ["blur"]);
  });

  it("stays parked when told again that the screen is active", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();
    rig.keeper.blurred(false);
    rig.keeper.setActive(true);
    rig.keeper.reclaim();
    rig.flush();
    assert.deepEqual(rig.events, ["focus"]);
  });

  it("drops a pending reclaim when keyboard navigation parks it", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();
    rig.keeper.reclaim(); // e.g. a result card cleared
    rig.keeper.blurred(false); // then the D-pad moved to a button
    rig.flush();
    assert.deepEqual(rig.events, ["focus"]);
  });

  it("does nothing on foreground while inactive", () => {
    const rig = keeperRig();
    rig.keeper.reclaim();
    rig.flush();
    assert.deepEqual(rig.events, []);
  });
});
