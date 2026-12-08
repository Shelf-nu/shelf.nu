/**
 * Tests for the flash notice: a notice from the layout loader opens the app's
 * toast once, and no notice opens nothing.
 *
 * @see {@link file://./flash-notice.tsx}
 */
import { render } from "@testing-library/react";
import { Provider, createStore } from "jotai";
import { describe, expect, it } from "vitest";
import { notificationAtom } from "~/atoms/notifications";
import { FlashNoticeToast } from "./flash-notice";

function renderWith(notice: Parameters<typeof FlashNoticeToast>[0]["notice"]) {
  const store = createStore();
  const view = render(
    <Provider store={store}>
      <FlashNoticeToast notice={notice} />
    </Provider>
  );
  return { store, ...view };
}

describe("FlashNoticeToast", () => {
  it("opens the toast with the notice the loader returned", () => {
    const { store } = renderWith({
      title: "Workspace switched",
      message: "You are now in ZZ Test Workspace.",
    });

    expect(store.get(notificationAtom)).toMatchObject({
      open: true,
      title: "Workspace switched",
      message: "You are now in ZZ Test Workspace.",
    });
  });

  it("keeps a name with markup in it as plain text", () => {
    const { store, container } = renderWith({
      title: "Workspace switched",
      message: "You are now in <img src=x onerror=alert(1)>.",
    });

    expect(store.get(notificationAtom).message).toBe(
      "You are now in <img src=x onerror=alert(1)>."
    );
    expect(container.querySelector("img")).toBeNull();
  });

  it.each([[null], [undefined]])(
    "opens nothing without a notice (%s)",
    (notice) => {
      const { store } = renderWith(notice);

      expect(store.get(notificationAtom).open).toBe(false);
    }
  );

  it("does not open the toast again when the layout re-renders with the same notice", () => {
    const notice = {
      title: "Workspace switched",
      message: "You are now in A.",
    };
    const { store, rerender } = renderWith(notice);
    store.set(notificationAtom, (previous) => ({ ...previous, open: false }));

    rerender(
      <Provider store={store}>
        <FlashNoticeToast notice={{ ...notice }} />
      </Provider>
    );

    expect(store.get(notificationAtom).open).toBe(false);
  });
});
