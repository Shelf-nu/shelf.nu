/**
 * Backup codes panel
 *
 * Shows a freshly created set of backup codes, the one time they can be seen.
 * The user can copy them or download them as a text file, and closes the
 * panel only after ticking that they have saved them. The codes live in
 * component state only: never in the URL, the loader or any browser storage.
 *
 * @see {@link file://./enroll-authenticator.tsx}
 * @see {@link file://./backup-codes-summary.tsx}
 */
import { useId, useState } from "react";
import { Button } from "~/components/shared/button";

/** The file name of the downloaded backup codes. */
export const BACKUP_CODES_FILE_NAME = "shelf-backup-codes.txt";

/** The codes as plain text, one per line. */
function codesAsText(codes: string[]): string {
  return `${codes.join("\n")}\n`;
}

/**
 * Saves the codes as a text file through a temporary object URL.
 *
 * @param codes - The backup codes
 */
function downloadCodes(codes: string[]) {
  const blob = new Blob([codesAsText(codes)], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = BACKUP_CODES_FILE_NAME;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * The one-time view of a new set of backup codes.
 *
 * @param props.codes - The plain backup codes
 * @param props.onDone - Called when the user confirms they saved the codes
 */
export function BackupCodesPanel({
  codes,
  onDone,
}: {
  codes: string[];
  onDone: () => void;
}) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const titleId = useId();
  const checkboxId = useId();

  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col gap-4 rounded border border-gray-200 bg-gray-25 p-4"
    >
      <div>
        <h4 id={titleId} className="text-base font-semibold">
          Save your backup codes
        </h4>
        <p className="text-sm text-gray-600">
          Each code works once. If you lose your authenticator, a backup code
          turns two-factor authentication off so you can sign in and set it up
          again. We cannot show these codes again.
        </p>
      </div>

      <ul className="grid grid-cols-2 gap-2 font-mono text-sm">
        {codes.map((code) => (
          <li key={code} className="rounded bg-white px-3 py-2 shadow-sm">
            {code}
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            void navigator.clipboard
              .writeText(codesAsText(codes))
              .then(() => setCopied(true));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
        <Button
          type="button"
          variant="secondary"
          onClick={() => downloadCodes(codes)}
        >
          Download
        </Button>
      </div>

      <label
        htmlFor={checkboxId}
        className="flex cursor-pointer select-none items-center gap-2 text-sm"
      >
        <input
          id={checkboxId}
          type="checkbox"
          checked={saved}
          onChange={(event) => setSaved(event.target.checked)}
          className="rounded-sm checked:bg-primary focus-within:ring-primary checked:hover:bg-primary checked:focus:bg-primary"
        />
        <span>I have saved these codes</span>
      </label>

      <div>
        <Button type="button" disabled={!saved} onClick={onDone}>
          Done
        </Button>
      </div>
    </section>
  );
}
