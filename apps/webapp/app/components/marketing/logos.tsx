import { ShelfTypography } from "~/components/icons/library";
import { fullLogoForDarkPages } from "~/config/logo-paths";
import { config } from "~/config/shelf.config";
import { tw } from "~/utils/tw";
import When from "../when/when";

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
        className="mx-1.5 inline h-[32px] transition duration-150 ease-linear"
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

  if (logoPath) {
    return <ConfiguredFullLogo logoPath={logoPath} className="h-full" />;
  }

  return (
    <img
      src="/static/images/logo-full-color(x2).png"
      alt="logo"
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
    return <img src={logoPath.symbol} alt="Shelf Logo" className={classes} />;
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

  if (logoPath) {
    return <ConfiguredFullLogo logoPath={logoPath} className={classes} />;
  }

  return (
    <img
      src="/static/images/logo-full-color(x2).png"
      alt="logo"
      className={classes}
    />
  );
};

/**
 * The configured full logo. When the config names a version for dark pages
 * that belongs to it (see {@link fullLogoForDarkPages}), both are rendered and
 * CSS (`only-light-theme` / `only-dark-theme` in global.css) shows the one
 * that matches the theme.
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
      <img src={logoPath.fullLogo} alt="Shelf Logo" className={className} />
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
