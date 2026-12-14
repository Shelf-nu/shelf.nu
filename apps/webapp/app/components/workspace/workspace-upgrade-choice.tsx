/**
 * Workspace Upgrade Choice
 *
 * The question the new-workspace form asks a buyer whose Personal workspace
 * already holds assets: turn that workspace into the Team workspace, or start
 * with an empty one. The answer is posted as `mode` with the rest of the form.
 * The page offers the choice only when the planner allows the conversion, and
 * the server decides again when the form is submitted.
 *
 * @see {@link file://./form.tsx} the form that renders it
 * @see {@link file://./../../modules/organization/workspace-upgrade.ts} the planner
 */
import { useId, useState } from "react";
import type { ReactNode } from "react";
import type { WorkspaceUpgradeOffer } from "~/modules/organization/workspace-upgrade";
import { tw } from "~/utils/tw";
import FormRow from "../forms/form-row";

/**
 * How the Team workspace is made: `convert` turns the Personal workspace into
 * it, `new` creates an empty one.
 */
export const WORKSPACE_CREATION_MODES = ["convert", "new"] as const;

/** One of {@link WORKSPACE_CREATION_MODES}. */
export type WorkspaceCreationMode = (typeof WORKSPACE_CREATION_MODES)[number];

/** Props of {@link WorkspaceUpgradeChoice}. */
type WorkspaceUpgradeChoiceProps = {
  /** Form field name the chosen mode is posted under. */
  name: string;
  /** What the Personal workspace holds, from the route loader. */
  offer: WorkspaceUpgradeOffer;
  /** Disables both options while the form submits. */
  disabled: boolean;
};

/**
 * Radio group for the {@link WorkspaceCreationMode}. Keeping the existing
 * workspace is selected by default.
 *
 * @param props - See {@link WorkspaceUpgradeChoiceProps}
 */
export function WorkspaceUpgradeChoice({
  name,
  offer,
  disabled,
}: WorkspaceUpgradeChoiceProps) {
  const [mode, setMode] = useState<WorkspaceCreationMode>("convert");
  const assets =
    offer.assetCount === 1 ? "1 asset" : `${offer.assetCount} assets`;

  return (
    <FormRow
      rowLabel="Starting point"
      subHeading="Your Personal workspace already has assets. Choose whether this Team workspace keeps them."
      className="mb-2 pt-0"
    >
      <fieldset className="flex w-full flex-col gap-2">
        <legend className="mb-2 text-sm font-medium text-gray-700 lg:sr-only">
          Starting point
        </legend>

        <ChoiceOption
          name={name}
          value="convert"
          checked={mode === "convert"}
          disabled={disabled}
          onSelect={setMode}
          title="Use my existing workspace"
        >
          <p>
            Your Personal workspace, with its {assets}, becomes this Team
            workspace. Assets, QR codes, images, locations, custom fields and
            history stay exactly as they are, so your printed labels keep
            working. You get a new, empty Personal workspace.
          </p>
          {offer.locksWhenPlanEnds ? (
            <p className="mt-1">
              If your Team plan ends, this workspace is locked until the plan is
              renewed. A Personal workspace is never locked when a plan ends.
            </p>
          ) : null}
        </ChoiceOption>

        <ChoiceOption
          name={name}
          value="new"
          checked={mode === "new"}
          disabled={disabled}
          onSelect={setMode}
          title="Start with an empty Team workspace"
        >
          <p>
            Your assets stay in your Personal workspace. Moving them here later
            means exporting and importing them, which creates new QR codes.
          </p>
        </ChoiceOption>
      </fieldset>
    </FormRow>
  );
}

/**
 * One option of the choice: a radio, its title as the label, and the
 * explanation linked as its description.
 */
function ChoiceOption({
  name,
  value,
  checked,
  disabled,
  onSelect,
  title,
  children,
}: {
  name: string;
  value: WorkspaceCreationMode;
  checked: boolean;
  disabled: boolean;
  onSelect: (value: WorkspaceCreationMode) => void;
  title: string;
  children: ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;

  return (
    <div
      className={tw(
        "flex items-start gap-3 rounded border p-3",
        checked ? "border-primary-300 bg-primary-25" : "border-gray-200"
      )}
    >
      <input
        id={id}
        type="radio"
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        onChange={() => onSelect(value)}
        aria-describedby={hintId}
        className="mt-0.5 text-primary-600 focus:ring-primary-500 disabled:cursor-not-allowed"
      />
      <div>
        <label
          htmlFor={id}
          className="block cursor-pointer text-sm font-medium text-gray-900"
        >
          {title}
        </label>
        <div id={hintId} className="text-xs text-gray-600">
          {children}
        </div>
      </div>
    </div>
  );
}
