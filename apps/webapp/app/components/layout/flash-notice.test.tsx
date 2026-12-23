/**
 * Tests for the flash notice: a notice cookie waiting when the layout mounts
 * opens the app's toast once and is deleted; no cookie, or a malformed one,
 * opens nothing.
 *
 * @see {@link file://./flash-notice.tsx}
 */
import { render } from "@testing-library/react";
import { Provider, createStore } from "jotai";
import { afterEach, describe, expect, it } from "vitest";
import { notificationAtom } from "~/atoms/notifications";
import {
  FLASH_NOTICE_COOKIE,
  expireFlashNoticeCookie,
  serializeFlashNoticeCookie,
} from "~/utils/flash-notice";
import type { FlashNotice } from "~/utils/flash-notice";
import { FlashNoticeToast } from "./flash-notice";

/** Leaves a notice cookie the way the server's `Set-Cookie` does. */
function leaveNotice(notice: FlashNotice) {
  // `document.cookie` takes one cookie with its attributes, as a header would.
  document.cookie = serializeFlashNoticeCookie(notice, {
    secure: false,
    maxAgeSeconds: 60,
  });
}

/** Mounts the component the way the layout does, on a fresh store. */
function mount({
  userId = "user-1",
  organizationId = "org-2",
}: { userId?: string; organizationId?: string } = {}) {
  const store = createStore();
  render(
    <Provider store={store}>
      <FlashNoticeToast userId={userId} organizationId={organizationId} />
    </Provider>
  );
  return store;
}

/**
 * Whether a notice value is still stored. happy-dom keeps an expired cookie as
 * an empty `name=` where a browser drops it, so an empty value counts as gone.
 */
const hasNoticeCookie = () =>
  document.cookie
    .split(";")
    .map((part) => part.trim())
    .some(
      (part) =>
        part.startsWith(`${FLASH_NOTICE_COOKIE}=`) &&
        part.length > `${FLASH_NOTICE_COOKIE}=`.length
    );

afterEach(() => {
  document.cookie = expireFlashNoticeCookie();
});

describe("FlashNoticeToast", () => {
  it("opens the toast with a waiting notice and deletes the cookie", () => {
    leaveNotice({
      title: "Workspace switched",
      message: "You are now in ZZ Test Workspace.",
    });

    const store = mount();

    expect(store.get(notificationAtom)).toMatchObject({
      open: true,
      title: "Workspace switched",
      message: "You are now in ZZ Test Workspace.",
    });
    expect(hasNoticeCookie()).toBe(false);
  });

  it("shows a notice once: the next page load opens nothing", () => {
    leaveNotice({ title: "Workspace switched", message: "You are now in A." });
    mount();

    const nextLoad = mount();

    expect(nextLoad.get(notificationAtom).open).toBe(false);
  });

  it("opens nothing when no notice is waiting", () => {
    expect(mount().get(notificationAtom).open).toBe(false);
  });

  it("deletes a malformed notice without showing it", () => {
    // Same attributes as the server writes, with a value that is no notice.
    document.cookie = serializeFlashNoticeCookie(
      { title: "T" },
      { secure: false, maxAgeSeconds: 60 }
    ).replace(/^[^;]+/, `${FLASH_NOTICE_COOKIE}=not%20json`);

    const store = mount();

    expect(store.get(notificationAtom).open).toBe(false);
    expect(hasNoticeCookie()).toBe(false);
  });

  it.each([
    ["another person signed in on this browser", { userId: "user-other" }],
    ["another workspace selected since", { organizationId: "org-other" }],
  ])("deletes a notice without showing it when %s", (_case, current) => {
    leaveNotice({
      title: "Workspace switched",
      message: "You are now in ZZ Test Workspace.",
      userId: "user-1",
      organizationId: "org-2",
    });

    const store = mount(current);

    expect(store.get(notificationAtom).open).toBe(false);
    expect(hasNoticeCookie()).toBe(false);
  });

  it("shows a notice to the person and workspace it names", () => {
    leaveNotice({
      title: "Workspace switched",
      message: "You are now in ZZ Test Workspace.",
      userId: "user-1",
      organizationId: "org-2",
    });

    expect(mount().get(notificationAtom).open).toBe(true);
  });

  it("keeps a name with markup in it as plain text", () => {
    leaveNotice({
      title: "Workspace switched",
      message: "You are now in <img src=x onerror=alert(1)>.",
    });

    const store = mount();

    expect(store.get(notificationAtom).message).toBe(
      "You are now in <img src=x onerror=alert(1)>."
    );
    expect(document.querySelector("img")).toBeNull();
  });
});
