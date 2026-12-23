/**
 * <WorkspaceUpgradeChoice> - unit tests
 *
 * The starting-point question on the new-workspace form: a labelled group of
 * two radios posted as `mode`, keeping the existing workspace by default, each
 * option described by its consequences.
 *
 * @see {@link file://./workspace-upgrade-choice.tsx}
 */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { WorkspaceUpgradeOffer } from "~/modules/organization/workspace-upgrade";
import { WorkspaceUpgradeChoice } from "./workspace-upgrade-choice";

/** Renders the choice inside a form so the posted value can be read. */
function renderChoice(
  offer: WorkspaceUpgradeOffer = {
    assetCount: 12,
    currency: "EUR",
    locksWhenPlanEnds: true,
  },
  disabled = false
) {
  render(
    <form aria-label="New workspace">
      <WorkspaceUpgradeChoice name="mode" offer={offer} disabled={disabled} />
    </form>
  );
  return screen.getByRole("form", { name: "New workspace" }) as HTMLFormElement;
}

const keep = () =>
  screen.getByRole("radio", { name: "Use my existing workspace" });
const startEmpty = () =>
  screen.getByRole("radio", { name: "Start with an empty Team workspace" });

describe("WorkspaceUpgradeChoice", () => {
  it("groups both options under a legend and keeps the existing workspace by default", () => {
    const form = renderChoice();

    expect(
      screen.getByRole("group", { name: "Starting point" })
    ).toContainElement(keep());
    expect(keep()).toBeChecked();
    expect(startEmpty()).not.toBeChecked();
    expect(new FormData(form).get("mode")).toBe("convert");
  });

  it("posts the empty workspace once the user picks it", async () => {
    const form = renderChoice();

    await userEvent.click(startEmpty());

    expect(startEmpty()).toBeChecked();
    expect(new FormData(form).get("mode")).toBe("new");
  });

  it("describes what keeping the workspace does, including the lock", () => {
    renderChoice();

    expect(keep()).toHaveAccessibleDescription(
      "Your Personal workspace, with its 12 assets, becomes this Team workspace. Assets, QR codes, images, locations, custom fields and history stay exactly as they are, so your printed labels keep working. You get a new, empty Personal workspace. If your Team plan ends, this workspace is locked until the plan is renewed. A Personal workspace is never locked when a plan ends."
    );
    expect(startEmpty()).toHaveAccessibleDescription(
      "Your assets stay in your Personal workspace. Moving them here later means exporting and importing them, which creates new QR codes."
    );
  });

  it("leaves out the lock where plans never lock a workspace", () => {
    renderChoice({
      assetCount: 1,
      currency: "EUR",
      locksWhenPlanEnds: false,
    });

    expect(keep()).toHaveAccessibleDescription(
      "Your Personal workspace, with its 1 asset, becomes this Team workspace. Assets, QR codes, images, locations, custom fields and history stay exactly as they are, so your printed labels keep working. You get a new, empty Personal workspace."
    );
  });

  it("disables both options while the form submits", () => {
    renderChoice(undefined, true);

    expect(keep()).toBeDisabled();
    expect(startEmpty()).toBeDisabled();
  });
});
