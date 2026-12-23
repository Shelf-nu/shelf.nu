import * as React from "react";
import type { ComponentPropsWithoutRef, ElementRef } from "react";
import { OTPInput, OTPInputContext } from "input-otp";
import { Minus } from "lucide-react";
import { tw } from "~/utils/tw";
import { InnerLabel } from "./inner-label";

const InputOTP = React.forwardRef<
  ElementRef<typeof OTPInput>,
  ComponentPropsWithoutRef<typeof OTPInput>
>(({ className, containerClassName, ...props }, ref) => (
  <OTPInput
    ref={ref}
    containerClassName={tw(
      "flex items-center gap-2 has-[:disabled]:opacity-50",
      containerClassName
    )}
    className={tw("disabled:cursor-not-allowed", className)}
    {...props}
  />
));
InputOTP.displayName = "InputOTP";

const InputOTPGroup = React.forwardRef<
  ElementRef<"div">,
  ComponentPropsWithoutRef<"div">
>(({ className, ...props }, ref) => (
  <div ref={ref} className={tw("flex items-center", className)} {...props} />
));
InputOTPGroup.displayName = "InputOTPGroup";

const InputOTPSlot = React.forwardRef<
  ElementRef<"div">,
  ComponentPropsWithoutRef<"div"> & { index: number }
>(({ index, className, ...props }, ref) => {
  const inputOTPContext = React.useContext(OTPInputContext);
  const { char, hasFakeCaret, isActive } = inputOTPContext.slots[index];

  return (
    <div
      ref={ref}
      className={tw(
        "border-input relative flex h-[42px] w-full items-center justify-center border-y border-r border-gray-300 text-[16px]  transition-all first:rounded-l-[4px] first:border-l last:rounded-r-[4px]",
        isActive && "z-10 ring-1 ring-primary-500",
        className
      )}
      {...props}
    >
      {char}
      {hasFakeCaret && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-4 w-[2px] animate-caret-blink bg-gray-500 duration-1000" />
        </div>
      )}
    </div>
  );
});
InputOTPSlot.displayName = "InputOTPSlot";

const InputOTPSeparator = React.forwardRef<
  ElementRef<"div">,
  ComponentPropsWithoutRef<"div">
>(({ ...props }, ref) => (
  <div ref={ref} role="separator" {...props}>
    <Minus />
  </div>
));
InputOTPSeparator.displayName = "InputOTPSeparator";

/**
 * Six-slot one-time code field with its label and error text.
 *
 * The underlying input defaults to `inputMode="numeric"` and
 * `autoComplete="one-time-code"`, so phones offer the digit keypad and the
 * code from the message.
 *
 * @param props.error - Error text shown under the field
 * @param props.onComplete - Called with the code once all six slots are filled
 * @param props.name - The form field name; `otp` unless given
 * @param props.inputRef - Ref to the underlying input, for focusing it
 * @param props.disabled - Disables the field
 * @param props.resetKey - Empties the field whenever this value changes. Pass
 *   the form's latest answer, so a refused code is not left in the slots: a
 *   full field takes no further digits, and the same code would be sent again.
 */
function ShelfOTP({
  error,
  onComplete,
  name = "otp",
  inputRef,
  disabled,
  resetKey,
}: {
  error?: string;
  onComplete?: (otp: string) => void;
  name?: string;
  inputRef?: React.Ref<HTMLInputElement>;
  disabled?: boolean;
  resetKey?: unknown;
}) {
  const errorId = React.useId();
  const [value, setValue] = React.useState("");
  // Compared during render, so the emptied field is what paints with the
  // answer that refused the code.
  const [seenResetKey, setSeenResetKey] = React.useState(resetKey);
  if (resetKey !== seenResetKey) {
    setSeenResetKey(resetKey);
    setValue("");
  }

  const innerRef = React.useRef<HTMLInputElement | null>(null);
  /** Hands the input to this component and to the caller's `inputRef`. */
  const setRefs = React.useCallback(
    (node: HTMLInputElement | null) => {
      innerRef.current = node;
      if (typeof inputRef === "function") inputRef(node);
      else if (inputRef) inputRef.current = node;
    },
    [inputRef]
  );

  // After a reset the next code is typed straight away. A disabled input
  // cannot take focus, so this waits for the form to be usable again.
  const focusedForKey = React.useRef(resetKey);
  React.useEffect(() => {
    if (disabled || focusedForKey.current === resetKey) return;
    focusedForKey.current = resetKey;
    innerRef.current?.focus({ preventScroll: true });
  }, [disabled, resetKey]);
  return (
    <div>
      <label className={tw("relative flex flex-col")} htmlFor={name}>
        <InnerLabel required>Code</InnerLabel>
        <InputOTP
          ref={setRefs}
          id={name}
          maxLength={6}
          name={name}
          value={value}
          onChange={setValue}
          required
          disabled={disabled}
          onComplete={onComplete}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
        >
          <InputOTPGroup className="w-full">
            <InputOTPSlot index={0} />
            <InputOTPSlot index={1} />
            <InputOTPSlot index={2} />
            <InputOTPSlot index={3} />
            <InputOTPSlot index={4} />
            <InputOTPSlot index={5} />
          </InputOTPGroup>
        </InputOTP>
      </label>
      <div id={errorId} className="!mt-1  text-sm text-error-500">
        {error}
      </div>
    </div>
  );
}

export { ShelfOTP, InputOTP, InputOTPGroup, InputOTPSlot, InputOTPSeparator };
