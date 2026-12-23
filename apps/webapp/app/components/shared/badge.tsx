import type { ReactNode } from "react";
import { userColorChipStyle } from "~/utils/color-contrast";
import { tw } from "~/utils/tw";

export const Badge = ({
  children,
  color,
  textColor,
  noBg = false,
  withDot = true,
  className = "",
}: {
  children: string | ReactNode;
  color: string;
  /**
   * Optional text color. If not provided, the color is treated as a user colour:
   * the text takes a darker shade of it on light pages and a lighter one on
   * dark pages (see `userColorChipStyle`).
   * Use this for predefined status badges where you want full control over the color combination.
   * When textColor is provided, the background color is used as-is without opacity.
   */
  textColor?: string;
  noBg?: boolean;
  withDot?: boolean;
  className?: string;
}) => {
  // Predefined status colours (with `textColor`) render as given; a user's
  // colour (a category) becomes a tinted chip whose text shade follows the
  // theme, see `userColorChipStyle`.
  const isUserColor = !textColor;

  return (
    <span
      style={
        isUserColor
          ? {
              ...userColorChipStyle(color),
              ...(noBg ? { backgroundColor: undefined } : {}),
            }
          : {
              backgroundColor: !noBg ? color : undefined,
              color: textColor,
            }
      }
      className={tw(
        "inline-flex items-center rounded-2xl py-[2px] pl-[6px] text-[12px] font-medium",
        isUserColor && "user-color-chip",
        withDot ? " gap-1 pr-2" : "px-2",
        className
      )}
    >
      {withDot ? (
        <div
          style={{
            backgroundColor: "currentColor",
          }}
          className="size-1.5 rounded-full"
        />
      ) : null}

      <span>{children}</span>
    </span>
  );
};
