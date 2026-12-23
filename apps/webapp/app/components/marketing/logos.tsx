import { ShelfTypography } from "~/components/icons/library";
import {
  fullLogoForDarkPages,
  SHELF_LOGO_PATHS,
  symbolNeedsPlateOnDark,
} from "~/config/logo-paths";
import { config } from "~/config/shelf.config";
import { tw } from "~/utils/tw";
import When from "../when/when";

/**
 * Sits a logo on a white plate on dark screens. A logo made for light pages
 * often has dark lettering, which disappears on the dark surface. Paper is
 * light, so printing leaves the logo as it is.
 */
const LIGHT_LOGO_PLATE_ON_DARK =
  "[@media_screen]:dark:rounded-md [@media_screen]:dark:bg-always-white [@media_screen]:dark:p-1";

/**
 * Logo shown in the sidebar
 * If a custom logo is used, we dynamically show that or the symbol depending on {optimisticMinimizedSidebar}
 */
export const ShelfSidebarLogo = ({ minimized }: { minimized: boolean }) => {
  const { logoPath } = config;

  /** If a custom logo is used, we just use that instead of doing the dynamic shelf typograpy */
  if (logoPath) {
    return minimized ? (
      <img
        src={logoPath.symbol}
        alt="Shelf Logo"
        className={tw(
          "mx-1.5 inline h-[32px] transition duration-150 ease-linear",
          symbolNeedsPlateOnDark(logoPath.symbol) && LIGHT_LOGO_PLATE_ON_DARK
        )}
      />
    ) : (
      <ConfiguredFullLogo
        logoPath={logoPath}
        className="mx-1.5 inline h-[32px] transition duration-150 ease-linear"
      />
    );
  }

  return (
    <>
      <img
        src="/static/images/shelf-symbol.png"
        alt="Shelf Logo"
        className="mx-1.5 inline h-[32px]"
      />
      <When truthy={!minimized}>
        <span className="logo-text transition duration-150 ease-linear">
          <ShelfTypography />
        </span>
      </When>
    </>
  );
};

/**
 * Logo shown in the header for mobile screen sizes
 */
export const ShelfMobileLogo = () => {
  const { logoPath } = config;

  return (
    <ConfiguredFullLogo
      logoPath={logoPath ?? SHELF_LOGO_PATHS}
      className="h-full"
    />
  );
};

/**
 * Lego symbol
 */
export const ShelfSymbolLogo = ({ className }: { className?: string }) => {
  const { logoPath } = config;
  const classes = tw("mx-auto mb-2 size-12", className);

  if (logoPath) {
    return (
      <img
        src={logoPath.symbol}
        alt="Shelf Logo"
        className={tw(
          classes,
          symbolNeedsPlateOnDark(logoPath.symbol) && LIGHT_LOGO_PLATE_ON_DARK
        )}
      />
    );
  }

  return (
    <img src="/static/images/shelf-symbol.png" alt="logo" className={classes} />
  );
};

/**
 * Full logo
 */
export const ShelfFullLogo = ({ className }: { className?: string }) => {
  const { logoPath } = config;
  const classes = tw(className);

  return (
    <ConfiguredFullLogo
      logoPath={logoPath ?? SHELF_LOGO_PATHS}
      className={classes}
    />
  );
};

/**
 * The configured full logo. When the config names a version for dark pages
 * that belongs to it (see {@link fullLogoForDarkPages}), both are rendered and
 * CSS (`only-light-theme` / `only-dark-theme` in global.css) shows the one
 * that matches the theme. Without one, dark pages show the light logo on a
 * white plate.
 *
 * @param props.logoPath - The logo paths from the app config
 * @param props.className - Sizing classes, applied to both images
 */
function ConfiguredFullLogo({
  logoPath,
  className,
}: {
  logoPath: NonNullable<typeof config.logoPath>;
  className?: string;
}) {
  const fullLogoOnDark = fullLogoForDarkPages(logoPath);
  if (!fullLogoOnDark) {
    return (
      <img
        src={logoPath.fullLogo}
        alt="Shelf Logo"
        className={tw(LIGHT_LOGO_PLATE_ON_DARK, className)}
      />
    );
  }
  return (
    <>
      <img
        src={logoPath.fullLogo}
        alt="Shelf Logo"
        className={tw("only-light-theme", className)}
      />
      <img
        src={fullLogoOnDark}
        // The hidden twin is display:none, so only one name is ever read.
        alt="Shelf Logo"
        className={tw("only-dark-theme", className)}
      />
    </>
  );
}
