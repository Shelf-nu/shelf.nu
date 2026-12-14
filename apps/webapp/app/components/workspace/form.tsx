import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import type { Organization, Currency } from "@prisma/client";
import { useAtom, useAtomValue } from "jotai";
import { useActionData } from "react-router";
import { useZorm } from "react-zorm";
import { z } from "zod";
import { updateDynamicTitleAtom } from "~/atoms/dynamic-title-atom";
import { fileErrorAtom } from "~/atoms/file";
import { useSearchParams } from "~/hooks/search-params";
import { useDisabled } from "~/hooks/use-disabled";
import type { WorkspaceUpgradeOffer } from "~/modules/organization/workspace-upgrade";
import { ISO_4217_CURRENCIES } from "~/utils/currency";
import { getValidationErrors } from "~/utils/http";
import type { DataOrErrorResponse } from "~/utils/http.server";
import { zodFieldIsRequired } from "~/utils/zod";
import { Form } from "../custom-form";
import { WorkspaceLogoField } from "./workspace-logo-field";
import {
  WORKSPACE_CREATION_MODES,
  WorkspaceUpgradeChoice,
} from "./workspace-upgrade-choice";
import FormRow from "../forms/form-row";
import { InnerLabel } from "../forms/inner-label";
import Input from "../forms/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../forms/select";
import { Button } from "../shared/button";
import { Card } from "../shared/card";
import { Spinner } from "../shared/spinner";

/**
 * The new-workspace form's fields. `mode` is posted only when the page offers
 * to turn the Personal workspace into the Team workspace; without it the form
 * creates a new, empty workspace.
 */
export const NewWorkspaceFormSchema = z.object({
  name: z.string().min(2, "Name is required"),
  currency: z.custom<Currency>(),
  mode: z.enum(WORKSPACE_CREATION_MODES).default("new"),
});

/** Pass props of the values to be used as default for the form fields */
interface Props {
  name?: Organization["name"];
  currency?: Organization["currency"];
  children?: string | ReactNode;
  /**
   * When set, the form first asks whether to turn the Personal workspace
   * into this Team workspace or start empty.
   */
  upgradeOffer?: WorkspaceUpgradeOffer | null;
}

/**
 * Form for creating a workspace: name, logo and currency, and, when the
 * route offers it, the choice to start from the Personal workspace.
 *
 * @param props - Default values for the fields; `children` is only used to
 * decide whether the currency row keeps its bottom border; `upgradeOffer`
 * shows the starting-point choice.
 */
export const WorkspaceForm = ({
  name,
  currency,
  children,
  upgradeOffer,
}: Props) => {
  const actionData = useActionData<DataOrErrorResponse>();
  const [searchParams] = useSearchParams();
  const zo = useZorm("NewQuestionWizardScreen", NewWorkspaceFormSchema);
  const disabled = useDisabled();
  const fileError = useAtomValue(fileErrorAtom);
  const [, updateTitle] = useAtom(updateDynamicTitleAtom);
  const nameFieldRef = useRef<HTMLInputElement>(null);

  /** Server-side errors, shown when client-side validation was bypassed. */
  const validationErrors = getValidationErrors<typeof NewWorkspaceFormSchema>(
    actionData?.error
  );

  const imageError =
    (actionData?.error?.additionalData?.field === "image"
      ? actionData?.error?.message
      : undefined) ?? fileError;

  useEffect(() => {
    const team = searchParams.get("team");
    if (!team && nameFieldRef.current) {
      nameFieldRef.current.focus();
    }
  }, [searchParams]);

  return (
    <Card className="w-full md:w-min">
      <Form
        ref={zo.ref}
        method="post"
        className="flex w-full flex-col gap-2"
        encType="multipart/form-data"
      >
        {upgradeOffer ? (
          <WorkspaceUpgradeChoice
            name={zo.fields.mode()}
            offer={upgradeOffer}
            disabled={disabled}
          />
        ) : null}

        <FormRow
          rowLabel={"Name"}
          subHeading={
            "Choose a name that represents your Organization. Make it easily recognizable for your team members."
          }
          className="border-b-0 pb-[10px] pt-0"
          required={zodFieldIsRequired(NewWorkspaceFormSchema.shape.name)}
        >
          <Input
            label="Name"
            hideLabel
            name={zo.fields.name()}
            disabled={disabled}
            error={validationErrors?.name?.message || zo.errors.name()?.message}
            onChange={updateTitle}
            className="w-full"
            defaultValue={name || undefined}
            placeholder=""
            required={zodFieldIsRequired(NewWorkspaceFormSchema.shape.name)}
            ref={nameFieldRef}
          />
        </FormRow>

        <FormRow
          rowLabel={"Main image"}
          className="border-b-0"
          subHeading={
            "Used to place your organization's logo or symbol. For best results, use a square image."
          }
        >
          <WorkspaceLogoField error={imageError} />
        </FormRow>

        <div>
          <FormRow
            rowLabel={"Currency"}
            className={children ? "border-b-0" : ""}
            subHeading="Choose the currency for your workspace. All ISO 4217 currencies are supported."
          >
            <InnerLabel hideLg>Currency</InnerLabel>

            <Select
              defaultValue={currency || "USD"}
              disabled={disabled}
              name={zo.fields.currency()}
            >
              <SelectTrigger className="px-3.5 py-3">
                <SelectValue placeholder="Choose a currency" />
              </SelectTrigger>
              <SelectContent
                position="popper"
                className="w-full min-w-[300px]"
                align="start"
              >
                <div className=" max-h-[320px] overflow-auto">
                  {ISO_4217_CURRENCIES.map((c) => (
                    <SelectItem value={c.code} key={c.code}>
                      <span className="mr-4 text-[14px] text-gray-700">
                        <span className="font-medium">{c.code}</span>
                        <span className="ml-2 text-gray-500">{c.name}</span>
                      </span>
                    </SelectItem>
                  ))}
                </div>
              </SelectContent>
            </Select>
          </FormRow>
        </div>
        <div className="text-right">
          <Button type="submit" disabled={disabled}>
            {disabled ? <Spinner /> : "Save"}
          </Button>
        </div>
      </Form>
    </Card>
  );
};
