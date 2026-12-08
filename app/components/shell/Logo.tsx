/**
 * The mark (brand system, 8 Dec 2026; public/brand/): a crash-test quadrant target, the symbol labs
 * paint on a dummy to film the point of impact, crossed by the dashed barrier. For Airbag the point of
 * impact is the touch: the price meets the level, and the claim deploys.
 */
export function LogoMark({ size = 28, className, title }: { size?: number; className?: string; title?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" role={title ? "img" : undefined} aria-hidden={title ? undefined : true} className={className}>
      {title ? <title>{title}</title> : null}
      <circle cx="16" cy="16" r="15" fill="#0b0c0e" />
      <path d="M16 16V1A15 15 0 0 0 1 16Z" fill="#ffc21a" />
      <path d="M16 16H31A15 15 0 0 1 16 31Z" fill="#ffc21a" />
      <circle cx="16" cy="16" r="15" fill="none" stroke="#0b0c0e" strokeWidth="1.2" />
      <path d="M0.5 16H31.5" stroke="#f1efe8" strokeWidth="1.4" strokeDasharray="2.4 1.8" />
      <circle cx="16" cy="16" r="2.6" fill="#f1efe8" stroke="#0b0c0e" strokeWidth="1.2" />
    </svg>
  );
}

/** Mark + name. The name is the display face (Anybody) set wide, the way the landing leaves it once inflated. */
export function Wordmark({ size = 28, tone = "ink" }: { size?: number; tone?: "ink" | "nylon" }) {
  return (
    <span className="flex items-center gap-2">
      <LogoMark size={size} />
      <span className={`font-display stretch-wide text-[1.15rem] font-extrabold uppercase leading-none tracking-[-0.01em] ${tone === "nylon" ? "text-nylon" : "text-ink"}`}>Airbag</span>
    </span>
  );
}
