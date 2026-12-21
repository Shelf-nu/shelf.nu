/**
 * Which devices are rugged handhelds with a built-in barcode scanner.
 *
 * The Scan tab offers scanner mode once on these devices. The check reads the
 * maker Android reports (`Build.MANUFACTURER` and `Build.BRAND`), not the
 * model: every model of these makers is a scanning handheld, and their model
 * names change every year. The list lives here and only here.
 *
 * iPhones and iPads never match: no iOS device has a built-in scanner. A
 * Bluetooth scanner on any phone is found another way (its first scan), see
 * {@link file://./scanner-mode.ts}.
 *
 * @see {@link file://./scanner-device.test.ts}
 */

/**
 * Makers whose Android devices are scanning handhelds, in lower case. A device
 * matches when its manufacturer or brand contains one of these as a word.
 *
 * Left out on purpose: phone makers with rugged phones but no scan engine
 * (Samsung XCover, Motorola phones, CAT, Kyocera); those scan with the
 * camera like any phone.
 */
export const HANDHELD_SCANNER_MAKERS = [
  "zebra",
  // Zebra's handhelds before the 2014 takeover (MC40, TC55).
  "motorola solutions",
  // Symbol, Zebra's older brand, still reported by some MC models.
  "symbol",
  "honeywell",
  // Intermec, now Honeywell (CN51, CK75).
  "intermec",
  "datalogic",
  "urovo",
  "newland",
  "unitech",
  "cipherlab",
  "chainway",
  "point mobile",
  "m3 mobile",
  "bluebird",
  "seuic",
  "idata",
  "munbyn",
  "janam",
] as const;

/** What a device reports about itself. */
export type DeviceIdentity = {
  /** `Platform.OS`. */
  os: string;
  /** Android `Build.MANUFACTURER`, e.g. "Zebra Technologies". */
  manufacturer?: string | null;
  /** Android `Build.BRAND`, e.g. "Zebra". */
  brand?: string | null;
};

/** Lower case, with anything that is not a letter or digit as one space. */
function normalise(value: string): string {
  return ` ${value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()} `;
}

/**
 * Whether the device is a handheld with a built-in scanner.
 *
 * @param device - What the device reports; see {@link DeviceIdentity}.
 * @returns True for an Android device made by one of
 *   {@link HANDHELD_SCANNER_MAKERS}.
 */
export function isHandheldScanner(device: DeviceIdentity): boolean {
  if (device.os !== "android") return false;
  const names = [device.manufacturer, device.brand]
    .filter((value): value is string => typeof value === "string")
    .map(normalise);
  return HANDHELD_SCANNER_MAKERS.some((maker) => {
    const word = ` ${maker} `;
    return names.some((name) => name.includes(word));
  });
}
