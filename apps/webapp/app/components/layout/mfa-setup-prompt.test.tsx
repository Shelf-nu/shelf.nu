/**
 * The "turn on two-factor" dialog shown after sign-in.
 *
 * Pins what each control posts, that the dialog closes only once the answer
 * is saved and offers a retry when saving fails, that "Not now" takes the
 * focus, that "Don't ask again" appears only after an earlier answer, and when
 * the layout's decision keeps the dialog away (not asked, workspace still
 * loading, the security page).
 *
 * @see {@link file://./mfa-setup-prompt.tsx}
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MfaSetupPromptDecision } from "./mfa-setup-prompt";
import { MfaSetupPrompt, MFA_SETUP_PROMPT_ACTION } from "./mfa-setup-prompt";

const mocks = vi.hoisted(() => ({
  fetcher: {
    state: "idle" as "idle" | "submitting" | "loading",
    data: undefined as unknown,
    submit: vi.fn(),
  },
  pathname: "/assets",
}));

// why: the dialog posts through a fetcher and reads the location, which need
// a data router; the stub fetcher lets each case play the server's answer.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useFetcher: () => mocks.fetcher,
    useLocation: () => ({ pathname: mocks.pathname }),
  };
});

beforeEach(() => {
  mocks.fetcher.state = "idle";
  mocks.fetcher.data = undefined;
  mocks.fetcher.submit.mockReset();
  mocks.pathname = "/assets";
});

const ASK: MfaSetupPromptDecision = { show: true, canDecline: false };

/** Renders the prompt as the layout does, returning a re-render helper. */
function renderPrompt(
  prompt: MfaSetupPromptDecision = ASK,
  { greetingName = "Sam", waiting = false } = {}
) {
  const ui = () => (
    <MfaSetupPrompt
      prompt={prompt}
      greetingName={greetingName}
      waiting={waiting}
    />
  );
  const view = render(ui());
  return () => view.rerender(ui());
}

/** Plays the server's answer to the last submission and re-renders. */
function serverAnswers(rerender: () => void, data: unknown) {
  act(() => {
    mocks.fetcher.state = "idle";
    mocks.fetcher.data = data;
    rerender();
  });
}

/** The fields and options of the last submission. */
function lastSubmission() {
  const [fields, options] = mocks.fetcher.submit.mock.calls.at(-1) ?? [];
  expect(options).toEqual({ method: "post", action: MFA_SETUP_PROMPT_ACTION });
  return fields as Record<string, string>;
}

describe("MfaSetupPrompt", () => {
  it("greets the person by name and explains what two-factor does", () => {
    renderPrompt();

    expect(
      screen.getByRole("alertdialog", {
        name: "Sam, protect your account with two-factor",
      })
    ).toBeInTheDocument();
    expect(
      screen.getByText(/cannot sign in without the code/)
    ).toBeInTheDocument();
  });

  it("works without a name", () => {
    renderPrompt(ASK, { greetingName: "" });

    expect(
      screen.getByRole("alertdialog", {
        name: "Protect your account with two-factor",
      })
    ).toBeInTheDocument();
  });

  it("puts the focus on 'Not now' when it opens", async () => {
    renderPrompt();

    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "Not now" })).toHaveFocus()
    );
  });

  it("'Set up two-factor' posts setup with a redirect to the security page", () => {
    renderPrompt();

    fireEvent.click(screen.getByRole("button", { name: "Set up two-factor" }));

    expect(lastSubmission()).toEqual({
      answer: "setup",
      redirectTo: "/account-details/security",
    });
  });

  it("'Not now' posts snooze once and closes only when the answer is saved", () => {
    const rerender = renderPrompt();

    fireEvent.click(screen.getByRole("button", { name: "Not now" }));

    expect(mocks.fetcher.submit).toHaveBeenCalledTimes(1);
    expect(lastSubmission()).toEqual({ answer: "snooze" });
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    serverAnswers(rerender, { success: true, error: null });

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("hands focus back to what had it before the dialog opened", async () => {
    const link = document.createElement("a");
    link.href = "/assets";
    link.textContent = "Assets";
    document.body.appendChild(link);
    link.focus();
    try {
      const rerender = renderPrompt();
      await vi.waitFor(() =>
        expect(screen.getByRole("button", { name: "Not now" })).toHaveFocus()
      );

      fireEvent.click(screen.getByRole("button", { name: "Not now" }));
      serverAnswers(rerender, { success: true, error: null });

      await vi.waitFor(() => expect(link).toHaveFocus());
    } finally {
      link.remove();
    }
  });

  it("closing with Escape counts as 'Not now'", () => {
    renderPrompt();

    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });

    expect(lastSubmission()).toEqual({ answer: "snooze" });
  });

  it("stays open with the error when saving fails, so the person can try again", () => {
    const rerender = renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));

    serverAnswers(rerender, {
      error: { message: "We could not save your answer. Please try again." },
    });

    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "We could not save your answer. Please try again."
    );
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(mocks.fetcher.submit).toHaveBeenCalledTimes(2);
  });

  it("does not post twice while an answer is being saved", () => {
    const rerender = renderPrompt();
    act(() => {
      mocks.fetcher.state = "submitting";
      rerender();
    });

    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });

    expect(mocks.fetcher.submit).not.toHaveBeenCalled();
  });

  it("offers 'Don't ask again' only after an earlier answer", () => {
    const { unmount } = render(
      <MfaSetupPrompt prompt={ASK} greetingName="Sam" waiting={false} />
    );
    expect(
      screen.queryByRole("button", { name: "Don't ask again" })
    ).not.toBeInTheDocument();
    unmount();

    renderPrompt({ show: true, canDecline: true });
    fireEvent.click(screen.getByRole("button", { name: "Don't ask again" }));

    expect(lastSubmission()).toEqual({ answer: "decline" });
  });

  it("shows nothing when the layout decided not to ask", () => {
    renderPrompt({ show: false });

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("waits while the workspace is still loading", () => {
    renderPrompt(ASK, { waiting: true });

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("stays off the security page, where the setup already is", () => {
    mocks.pathname = "/account-details/security";

    renderPrompt();

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});
