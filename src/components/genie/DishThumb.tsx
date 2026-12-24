"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { getDishMedia } from "@/lib/ui/dishMedia";

/**
 * Local, fallback-safe dish visual. Renders the mapped SVG under
 * /images/dishes/ when available; on error shows the warm gradient + icon
 * instead of any broken image or external hotlink.
 */
export function DishThumb({
  name,
  className,
  iconSize = 20,
  rounded = "rounded-[10px]",
}: {
  name: string;
  className?: string;
  iconSize?: number;
  rounded?: string;
}) {
  const media = React.useMemo(() => getDishMedia(name), [name]);
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    setFailed(false);
  }, [media.src]);

  const Icon = media.Icon;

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
    >
      {!failed ? (
        <img
          src={media.src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <Icon size={iconSize} className="text-[var(--color-text-secondary)]/75" />
      )}
    </span>
  );
}
