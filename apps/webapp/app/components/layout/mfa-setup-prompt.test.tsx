/**
 * The "turn on two-factor" dialog shown after sign-in.
 *
 * Pins what each control posts, that "Don't ask again" appears only once the
 * prompt was put off before, and that the dialog stays off the security page.
 *
 * @see {@link file://./mfa-setup-prompt.tsx}
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MfaSetupPrompt, MFA_SETUP_PROMPT_ACTION } from "./mfa-setup-prompt";

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  navigate: vi.fn(),
  pathname: "/assets",
}));

// why: the dialog posts through a fetcher and navigates, which need a data
// router; stubs record what it sends and where it goes.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useFetcher: () => ({
      state: "idle",
      data: undefined,
      submit: mocks.submit,
    }),
    useNavigate: () => mocks.navigate,
    useLocation: () => ({ pathname: mocks.pathname }),
  };
});

beforeEach(() => {
  mocks.submit.mockReset();
  mocks.navigate.mockReset();
  mocks.pathname = "/assets";
});

/** The answer the dialog posted, from the last fetcher submission. */
function postedAnswer() {
  const [formData, options] = mocks.submit.mock.calls.at(-1) ?? [];
  expect(options).toEqual({ method: "post", action: MFA_SETUP_PROMPT_ACTION });
  return (formData as { answer: string }).answer;
}

describe("MfaSetupPrompt", () => {
  it("greets the person by name and explains what two-factor does", () => {
    render(<MfaSetupPrompt greetingName="Sam" canDecline={false} />);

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
    render(<MfaSetupPrompt greetingName="" canDecline={false} />);

    expect(
      screen.getByRole("alertdialog", {
        name: "Protect your account with two-factor",
      })
    ).toBeInTheDocument();
  });

  it("'Set up two-factor' posts setup and opens the security page", () => {
    render(<MfaSetupPrompt greetingName="Sam" canDecline={false} />);

    fireEvent.click(screen.getByRole("button", { name: "Set up two-factor" }));

    expect(postedAnswer()).toBe("setup");
    expect(mocks.navigate).toHaveBeenCalledWith("/account-details/security");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("'Not now' posts snooze and closes", () => {
    render(<MfaSetupPrompt greetingName="Sam" canDecline={false} />);

    fireEvent.click(screen.getByRole("button", { name: "Not now" }));

    expect(postedAnswer()).toBe("snooze");
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("closing with Escape counts as 'Not now'", () => {
    render(<MfaSetupPrompt greetingName="Sam" canDecline={false} />);

    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });

    expect(postedAnswer()).toBe("snooze");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("offers 'Don't ask again' only when the prompt was put off before", () => {
    const { unmount } = render(
      <MfaSetupPrompt greetingName="Sam" canDecline={false} />
    );
    expect(
      screen.queryByRole("button", { name: "Don't ask again" })
    ).not.toBeInTheDocument();
    unmount();

    render(<MfaSetupPrompt greetingName="Sam" canDecline />);
    fireEvent.click(screen.getByRole("button", { name: "Don't ask again" }));

    expect(postedAnswer()).toBe("decline");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("stays off the security page, where the setup already is", () => {
    mocks.pathname = "/account-details/security";

    render(<MfaSetupPrompt greetingName="Sam" canDecline={false} />);

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});
