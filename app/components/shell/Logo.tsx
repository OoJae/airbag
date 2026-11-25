/** The mark: a price path that comes down and touches a dashed barrier line. */
export function LogoMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className={className}>
      <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" fill="#15171b" stroke="#3a404b" />
      <path d="M4 21.5H28" stroke="#f2a900" strokeWidth="2" strokeDasharray="3.2 2.2" />
      <path
        d="M4.5 8.5 L9 11.5 L12.5 9.5 L16.5 15 L19 13.5 L21.6 21.5"
        fill="none"
        stroke="#fbfaf6"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="21.6" cy="21.5" r="2.7" fill="#f2a900" stroke="#15171b" strokeWidth="1.2" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="flex items-center gap-2">
      <LogoMark />
      <span className="text-[1.15rem] font-bold tracking-[-0.03em] text-ink">Airbag</span>
    </span>
  );
}
