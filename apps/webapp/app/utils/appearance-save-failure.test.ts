/**
 * Which save failures the settings page survives: only a theme save that got
 * no answer. Every other form, and every other kind of failure, behaves as it
 * did without the client action.
 *
 * @see {@link file://./appearance-save-failure.ts}
 */
import { describe, expect, it } from "vitest";
import {
  getAppearanceSaveFailure,
  keepAppearanceOnSaveFailure,
} from "./appearance-save-failure";

// @vitest-environment node

/** A settings form post with the given intent. */
function post(intent: string) {
  return new Request("http://localhost/account-details/general", {
    method: "POST",
    body: new URLSearchParams({ intent, type: intent, theme: "light" }),
  });
}

const dropped = () => Promise.reject(new TypeError("Failed to fetch"));

describe("keepAppearanceOnSaveFailure", () => {
  it("returns a dropped theme save as data the card can show", async () => {
    const result = (await keepAppearanceOnSaveFailure({
      request: post("updateAppearance"),
      serverAction: dropped,
    })) as unknown as { data: unknown; init: { status: number } };

    expect(getAppearanceSaveFailure(result.data)).toEqual({
      kind: "network",
      status: null,
    });
    // An error status, so the router does not revalidate against a server
    // that just failed to answer.
    expect(result.init.status).toBe(503);
  });

  it("passes the server's own answer through untouched", async () => {
    const answer = { error: null, saved: true };
    expect(
      await keepAppearanceOnSaveFailure({
        request: post("updateAppearance"),
        serverAction: () => Promise.resolve(answer),
      })
    ).toBe(answer);
  });

  it("leaves every other form on the page to the error page as before", async () => {
    await expect(
      keepAppearanceOnSaveFailure({
        request: post("updateUser"),
        serverAction: dropped,
      })
    ).rejects.toThrow("Failed to fetch");
  });

  it("rethrows a failure that is not a dropped request", async () => {
    const bug = new TypeError("cannot read properties of undefined");
    await expect(
      keepAppearanceOnSaveFailure({
        request: post("updateAppearance"),
        serverAction: () => Promise.reject(bug),
      })
    ).rejects.toBe(bug);
  });

  it("still sends the server action the full form body", async () => {
    const request = post("updateAppearance");
    let theme: FormDataEntryValue | null = null;
    await keepAppearanceOnSaveFailure({
      request,
      serverAction: async () => {
        theme = (await request.formData()).get("theme");
        return null;
      },
    });
    expect(theme).toBe("light");
  });
});
