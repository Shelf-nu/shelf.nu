import { forwardRef } from "react";
import type { TextareaHTMLAttributes, ChangeEvent } from "react";

import { EditorV2 } from "../editor-v2/editor-v2";
import type { EditorMentionsConfig } from "../editor-v2/types";

interface Props extends TextareaHTMLAttributes<any> {
  /** Turns on the "@" mention picker. See `EditorV2`. */
  mentions?: EditorMentionsConfig;
  label: string;
  name: string;
  disabled?: boolean;
  placeholder: string;
  defaultValue: string;
  className?: string;
}

export const MarkdownEditor = forwardRef<HTMLTextAreaElement, Props>(
  function MarkdownEditor(props, ref) {
    const { onChange, ...rest } = props;

    return (
      <EditorV2
        {...rest}
        ref={ref}
        onChange={
          onChange
            ? (value) => {
                onChange({
                  target: { value },
                  currentTarget: { value },
                } as unknown as ChangeEvent<HTMLTextAreaElement>);
              }
            : undefined
        }
      />
    );
  }
);
