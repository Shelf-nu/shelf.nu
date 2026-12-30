import { forwardRef } from "react";
import type { HTMLAttributes, ReactNode } from "react";
import { userColorChipStyle } from "~/utils/color-contrast";
import { tw } from "~/utils/tw";

type TagProps = HTMLAttributes<HTMLSpanElement> & {
  children: ReactNode;
  color?: string;
  withDot?: boolean;
};

export const Tag = forwardRef<HTMLSpanElement, TagProps>(function Tag(
  { children, className, color, withDot = false, ...props },
  ref
) {
  return (
    <span
      ref={ref}
      className={tw(
        "inline-flex items-center rounded-2xl bg-gray-100 py-0.5 pl-1.5 text-[12px] font-medium text-gray-700",
        color && "user-color-chip",
        withDot ? " gap-1 pr-2" : "px-2",
        className
      )}
      style={color ? userColorChipStyle(color) : undefined}
      {...props}
    >
      {withDot ? (
        <span
          className="size-1.5 rounded-full"
          style={{
            backgroundColor: "currentColor",
          }}
        />
      ) : null}
      {children}
    </span>
  );
});
