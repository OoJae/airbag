"use client";

import { useEffect, useId, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { Direction, Provenance } from "@/lib/data";

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

type Variant = "primary" | "secondary" | "ghost" | "danger";

export function Button({
  variant = "secondary",
  size = "md",
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" | "lg" }) {
  return (
    <button
      {...rest}
      className={cx(
        "btn-deploy inline-flex items-center justify-center gap-2 rounded-xl font-semibold disabled:cursor-not-allowed disabled:opacity-50",
        size === "sm" && "h-8 px-3 text-sm",
        size === "md" && "h-10 px-4 text-sm",
        size === "lg" && "h-12 px-5 text-base",
        variant === "primary" && "bg-accent text-on-accent hover:brightness-95 active:brightness-90",
        variant === "secondary" && "border border-line-strong bg-surface text-ink hover:bg-surface-2",
        variant === "ghost" && "text-ink-2 hover:bg-surface-2 hover:text-ink",
        variant === "danger" && "border border-bad/40 bg-surface text-bad hover:bg-surface-2",
        className,
      )}
    />
  );
}

export function Card({
  children,
  className,
  id,
  labelledBy,
}: {
  children: ReactNode;
  className?: string;
  id?: string;
  labelledBy?: string;
}) {
  return (
    <section
      id={id}
      aria-labelledby={labelledBy}
      className={cx("rounded-2xl border border-line bg-surface shadow-card", className)}
    >
      {children}
    </section>
  );
}

export function Badge({
  children,
  tone = "neutral",
  className,
}: {
  children: ReactNode;
  tone?: "neutral" | "accent" | "up" | "down" | "good" | "warn" | "bad" | "info";
  className?: string;
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide",
        tone === "neutral" && "bg-surface-2 text-ink-2",
        tone === "accent" && "bg-accent-soft text-accent-ink",
        tone === "up" && "bg-up-soft text-up",
        tone === "down" && "bg-down-soft text-down",
        tone === "good" && "bg-surface-2 text-good",
        tone === "warn" && "bg-accent-soft text-warn",
        tone === "bad" && "bg-down-soft text-bad",
        tone === "info" && "bg-surface-2 text-info",
        className,
      )}
    >
      {children}
    </span>
  );
}

const PROVENANCE: Record<Provenance, { label: string; tone: "warn" | "info" | "good" | "neutral" }> = {
  mock: { label: "Mock data", tone: "warn" },
  projection: { label: "Projection", tone: "warn" },
  backtest: { label: "Backtest · real data", tone: "info" },
  live: { label: "Live", tone: "good" },
};

export function ProvenanceBadge({ p }: { p: Provenance }) {
  const v = PROVENANCE[p];
  return <Badge tone={v.tone}>{v.label}</Badge>;
}

export function DirectionTag({ direction, compact }: { direction: Direction; compact?: boolean }) {
  const up = direction === "up";
  return (
    <span className={cx("inline-flex items-center gap-1 font-semibold", up ? "text-up" : "text-down")}>
      <svg aria-hidden width="10" height="10" viewBox="0 0 10 10">
        <path d={up ? "M5 1 L9 8 L1 8 Z" : "M5 9 L9 2 L1 2 Z"} fill="currentColor" />
      </svg>
      {compact ? (up ? "Up" : "Down") : up ? "Touch up" : "Touch down"}
    </span>
  );
}

export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  size = "md",
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: ReactNode }>;
  onChange: (v: T) => void;
  size?: "sm" | "md";
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-xl border border-line bg-surface-2 p-0.5">
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(o.value)}
            className={cx(
              "rounded-[10px] font-semibold transition-colors",
              size === "sm" ? "px-2.5 py-1 text-xs" : "px-3 py-1.5 text-sm",
              on ? "bg-surface text-ink shadow-card" : "text-muted hover:text-ink",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function Stat({
  label,
  value,
  sub,
  className,
}: {
  label: ReactNode;
  value: ReactNode;
  sub?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx("min-w-0", className)}>
      <div className="text-xs font-medium text-muted">{label}</div>
      <div className="num mt-0.5 text-lg font-semibold text-ink">{value}</div>
      {sub ? <div className="mt-0.5 text-xs text-muted">{sub}</div> : null}
    </div>
  );
}

/** Accessible modal built on <dialog>. On small screens it docks to the bottom as a sheet. */
export function Sheet({
  open,
  onClose,
  title,
  children,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
    } else if (!open && d.open) {
      if (typeof d.close === "function") d.close();
      else d.removeAttribute("open");
    }
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      // React propagates dialog close/cancel through the component tree, so a nested sheet (the
      // attestation inside a claim ticket) would otherwise close its parent too.
      onClose={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className={cx(
        "m-0 mt-auto w-full max-w-none rounded-t-3xl border border-line bg-surface p-0 text-ink shadow-card backdrop:bg-black/50 backdrop:backdrop-blur-[2px]",
        "sm:m-auto sm:rounded-3xl",
        wide ? "sm:max-w-2xl" : "sm:max-w-lg",
        "max-h-[92dvh]",
      )}
    >
      {open ? (
        <div className="flex max-h-[92dvh] flex-col">
          <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
            <h2 id={titleId} className="text-lg font-semibold leading-snug">
              {title}
            </h2>
            <button
              type="button"
              onClick={onClose}
              className="-mr-1 rounded-lg p-1.5 text-muted hover:bg-surface-2 hover:text-ink"
              aria-label="Close"
            >
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
                <path d="M4 4l10 10M14 4L4 14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <div className="overflow-y-auto px-5 py-4">{children}</div>
        </div>
      ) : null}
    </dialog>
  );
}

export function InfoNote({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "accent" | "bad" }) {
  return (
    <div
      className={cx(
        "rounded-xl border px-3 py-2.5 text-sm leading-relaxed",
        tone === "neutral" && "border-line bg-surface-2 text-ink-2",
        tone === "accent" && "deployed border-accent/40 bg-accent-soft text-ink",
        tone === "bad" && "border-bad/30 bg-down-soft text-ink",
      )}
    >
      {children}
    </div>
  );
}

/**
 * Every app page opens on the landing's stage: a full-bleed cabin band with crash-target corners, the
 * eyebrow as a crash-yellow HUD label, the title in the display face (it inflates its width once, on
 * arrival: the page's one moment), and the dashed barrier with its touch point along the foot.
 */
export function PageHeader({
  eyebrow,
  title,
  children,
  aside,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  children?: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <header className="page-stage">
      <span className="stage-corner stage-tl" aria-hidden />
      <span className="stage-corner stage-tr" aria-hidden />
      <div className="relative mx-auto flex max-w-6xl flex-col gap-6 px-4 pb-14 pt-10 sm:pt-14 md:flex-row md:items-end md:justify-between">
        <div className="max-w-3xl">
          {eyebrow ? <div className="label mb-4 text-crash">{eyebrow}</div> : null}
          <h1 className="page-title font-display text-[clamp(2.2rem,5.2vw,4.4rem)] font-[750] leading-[0.98] tracking-[-0.028em] text-nylon">{title}</h1>
          {children ? (
            <div className="mt-5 max-w-2xl text-base leading-relaxed text-nylon/75 [&_a]:font-semibold [&_a]:text-crash [&_a]:underline [&_a]:underline-offset-2 [&_code]:text-nylon">
              {children}
            </div>
          ) : null}
        </div>
        {aside ? <div className="shrink-0">{aside}</div> : null}
      </div>
      <div className="stage-barrier" aria-hidden>
        <span className="stage-touch" />
      </div>
    </header>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cx("animate-pulse rounded-xl bg-surface-2", className)} />;
}
