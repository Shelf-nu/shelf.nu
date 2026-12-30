/**
 * The first step of adding an authenticator asks for the right proof: an
 * emailed code for a first authenticator (with a button that sends it), a
 * current authenticator code otherwise.
 *
 * @see {@link file://./enroll-authenticator.tsx}
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { EnrollAuthenticator } from "./enroll-authenticator";

/**
 * Renders the flow inside a router whose action stands in for the Security
 * action.
 *
 * @param hasAuthenticator - Whether the user already has an authenticator
 * @param action - Receives each posted form and returns the action's answer
 */
function renderFlow(
  hasAuthenticator: boolean,
  action: (form: FormData) => unknown = () => ({ error: null })
) {
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <EnrollAuthenticator
          action="/"
          hasAuthenticator={hasAuthenticator}
          onDone={vi.fn()}
        />
      ),
      action: async ({ request }) => action(await request.formData()),
    },
  ]);
  render(<Stub />);
}

describe("EnrollAuthenticator: first step", () => {
  it("asks a user without an authenticator for an emailed code and sends it on request", async () => {
    const posted: string[] = [];
    renderFlow(false, (form) => {
      posted.push(String(form.get("intent")));
      return { error: null, setupCodeSent: true };
    });

    expect(screen.getByLabelText(/Email code/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Current code/)).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", { name: "Email me a code" })
    );

    expect(
      await screen.findByText(/Code sent\. Check your inbox/)
    ).toBeInTheDocument();
    expect(posted).toEqual(["send-setup-code"]);
    expect(
      screen.getByRole("button", { name: "Send a new code" })
    ).toBeInTheDocument();
  });

  it("shows why a code could not be sent", async () => {
    renderFlow(false, () => ({
      error: {
        message:
          "We just emailed you a code. You can ask for another in 40 seconds.",
      },
    }));

    await userEvent.click(
      screen.getByRole("button", { name: "Email me a code" })
    );

    expect(
      await screen.findByText(/You can ask for another in 40 seconds/)
    ).toBeInTheDocument();
  });

  it("holds Continue while a code is being sent, so the two requests never overlap", async () => {
    let finishSend: (value: unknown) => void = () => {};
    renderFlow(
      false,
      () =>
        new Promise((resolve) => {
          finishSend = resolve;
        })
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Email me a code" })
    );

    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled()
    );

    finishSend({ error: null, setupCodeSent: true });
    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled()
    );
  });

  it("posts the emailed code with the name", async () => {
    let started: Record<string, string> | null = null;
    renderFlow(false, (form) => {
      started = Object.fromEntries(form) as Record<string, string>;
      return { error: null };
    });

    await userEvent.type(screen.getByLabelText(/Email code/), "482913");
    await userEvent.type(screen.getByLabelText(/Name/), "Phone");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    await vi.waitFor(() =>
      expect(started).toMatchObject({
        intent: "start-enrollment",
        emailCode: "482913",
        friendlyName: "Phone",
      })
    );
  });

  it("asks a user who has an authenticator for a current code instead", () => {
    renderFlow(true);

    expect(screen.getByLabelText(/Current code/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Email code/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Email me a code" })
    ).not.toBeInTheDocument();
  });
});

describe("EnrollAuthenticator: scan step", () => {
  it("keeps the QR code on fixed white, so it scans in dark mode too", async () => {
    renderFlow(false, () => ({
      error: null,
      factorId: "factor-1",
      qrCodeImage: "data:image/gif;base64,AAAA",
      secret: "TESTSECRET",
    }));

    await userEvent.type(screen.getByLabelText(/Email code/), "482913");
    await userEvent.type(screen.getByLabelText(/Name/), "Phone");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    const qrCode = await screen.findByRole("img", { name: /QR code/ });
    expect(qrCode).toHaveClass("bg-always-white");
    // `bg-white` is the page surface and turns dark with the theme.
    expect(qrCode).not.toHaveClass("bg-white");
  });
});
