/**
 * A drawn checkbox for rows that act as checkboxes. The unchecked box is
 * filled with the text colour (callers pass `text-surface` for an empty box)
 * and edged in gray-300; the checked box takes a primary tint behind a check
 * in the text colour. All colours come from theme classes, so the box follows
 * dark mode.
 */
import type { SVGProps } from "react";
import { tw } from "~/utils/tw";

type FakeCheckboxProps = SVGProps<SVGSVGElement> & {
  checked?: boolean;
  /** Tailwind fill class for the checked box's background. */
  fillClassName?: string;
};

export const FakeCheckbox = ({
  checked,
  fillClassName = "fill-primary-50",
  ...svgProps
}: FakeCheckboxProps) =>
  checked ? (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      {...svgProps}
    >
      <rect
        x="0.5"
        y="0.5"
        width="19"
        height="19"
        rx="5.5"
        className={tw(fillClassName)}
      />
      <path
        d="M14.6668 6.5L8.25016 12.9167L5.3335 10"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect
        x="0.5"
        y="0.5"
        width="19"
        height="19"
        rx="5.5"
        stroke="currentColor"
      />
    </svg>
  ) : (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      {...svgProps}
    >
      <rect
        x="0.5"
        y="0.5"
        width="19"
        height="19"
        rx="5.5"
        fill="currentColor"
      />
      <rect
        x="0.5"
        y="0.5"
        width="19"
        height="19"
        rx="5.5"
        className="stroke-gray-300"
      />
    </svg>
  );
