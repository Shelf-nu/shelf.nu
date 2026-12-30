import type { ReactNode } from "react";
import { Button } from "../shared/button";
import type { IconType } from "../shared/icons-map";
import iconsMap from "../shared/icons-map";

interface Props {
  title: string;
  content: string;
  cta?: {
    to: string | undefined;
    text: string | undefined;
  };
  icon: IconType;
  /** Extra content under the message, e.g. an action that is not a link. */
  children?: ReactNode;
}

export default function BlockInteractions({
  title,
  content,
  cta = undefined,
  icon,
  children,
}: Props) {
  return (
    // `h-screen` is the fallback for browsers without dynamic viewport units,
    // so the overlay still covers the page on the ones this screen exists for.
    <div className="fixed z-[9999999] h-screen w-screen bg-canvas px-4 py-16 supports-[height:100dvh]:h-dvh md:p-16">
      <img
        src="/static/images/bg-overlay1.png"
        alt="background"
        // Deferred so a hidden instance (the browser-support gate in root.tsx)
        // does not download the image on every page load.
        loading="lazy"
        // A near-white grid pattern: shown behind the light card only.
        className="only-light-theme absolute left-0 top-0 -z-10 size-full object-cover"
      />
      <div className="flex size-full items-center justify-center bg-white shadow-xl">
        <div className="max-w-[400px] p-6 text-center">
          <div className="mb-4 inline-flex items-center justify-center rounded-full border-8 border-solid border-primary-50 bg-primary-100 p-2 text-primary">
            {iconsMap[icon]}
          </div>
          <h1 className="text-[18px] font-semibold leading-7">{title}</h1>
          <p className="text-gray-600">{content}</p>
          {cta?.to && cta?.text && (
            <Button
              to={cta.to}
              target="_blank"
              rel="noopener noreferrer"
              variant="secondary"
              width="full"
              className="mt-8"
            >
              {cta.text}
            </Button>
          )}
          {children}
        </div>
      </div>
    </div>
  );
}
