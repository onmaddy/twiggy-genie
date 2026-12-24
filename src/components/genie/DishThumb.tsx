"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { getDishMedia } from "@/lib/ui/dishMedia";

/**
 * Local, fallback-safe dish visual. Prefers the local JPG photo under
 * /images/dishes/ for the dish slug; onError retries the local category SVG
 * tile and finally degrades to the warm gradient + icon. Never uses an
 * external/hotlinked URL.
 */
export function DishThumb({
  name,
  className,
  iconSize = 20,
  rounded = "rounded-[10px]",
  showCaption = false,
  caption = "Illustrative photo",
}: {
  name: string;
  className?: string;
  iconSize?: number;
  rounded?: string;
  showCaption?: boolean;
  caption?: string;
}) {
  const media = React.useMemo(() => getDishMedia(name), [name]);
  const candidates = React.useMemo(() => {
    const list = [media.src];
    if (media.fallbackSrc && media.fallbackSrc !== media.src) list.push(media.fallbackSrc);
    return list;
  }, [media.src, media.fallbackSrc]);
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    setAttempt(0);
  }, [media.src, media.fallbackSrc, name]);

  const Icon = media.Icon;
  const currentSrc = candidates[attempt];

  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden",
        rounded,
        className
      )}
      style={{ background: media.gradient }}
      aria-hidden="true"
      data-dish-media={media.id}
      data-dish-has-photo={media.hasPhoto ? "true" : "false"}
    >
      {currentSrc ? (
        <img
          src={currentSrc}
          alt=""
          title={caption}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setAttempt((prev) => prev + 1)}
          className="h-full w-full object-cover"
        />
      ) : (
        <Icon size={iconSize} className="text-[var(--color-text-secondary)]/75" />
      )}
      {showCaption && currentSrc && (
        <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-white/85 px-1 py-0.5 text-center text-[8px] font-medium leading-tight text-[var(--color-text-secondary)]">
          {caption}
        </span>
      )}
    </span>
  );
}
