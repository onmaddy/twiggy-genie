import { cn } from "@/lib/utils";

/** FSSAI-accurate dietary symbols: custom SVG, photo-free. */
export function FssaiMark({
  vegType,
  jainFriendly,
  className,
}: {
  vegType: string;
  jainFriendly?: boolean;
  className?: string;
}) {
  const isVeg = vegType === "veg";
  const isEgg = vegType === "egg";
  const color = isVeg ? "#15803D" : isEgg ? "#9A5B00" : "#8C3B1A";
  return (
    <span className={cn("inline-flex items-center gap-1.5", className)} aria-label={isVeg ? "Vegetarian" : isEgg ? "Contains egg" : "Non-vegetarian"}>
      <svg width="16" height="16" viewBox="0 0 16 16" role="img" aria-hidden="true">
        <rect x="1" y="1" width="14" height="14" rx="2" fill="white" stroke={color} strokeWidth="1.5" />
        {isVeg ? (
          <circle cx="8" cy="8" r="3.5" fill={color} />
        ) : isEgg ? (
          <>
            <circle cx="8" cy="8" r="3.5" fill="none" stroke={color} strokeWidth="1.5" />
            <circle cx="8" cy="8" r="1.5" fill={color} />
          </>
        ) : (
          <polygon points="8,4.2 11.6,11 4.4,11" fill={color} />
        )}
      </svg>
      {jainFriendly && (
        <span className="inline-flex items-center rounded-[var(--radius-pill)] bg-[var(--color-jain-tint)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--color-jain-teal)]">
          Jain
        </span>
      )}
      {isEgg && (
        <span className="inline-flex items-center rounded-[var(--radius-pill)] bg-[var(--color-egg-tint)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--color-egg-amber)]">
          Egg
        </span>
      )}
    </span>
  );
}
