"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cx } from "@/components/ui";

export const NAV = [
  { href: "/board/", label: "Hit Board", short: "Board", icon: "board" },
  { href: "/cover/", label: "Cover", short: "Cover", icon: "cover" },
  { href: "/radar/", label: "Radar", short: "Radar", icon: "radar" },
  { href: "/verify/", label: "Verify", short: "Verify", icon: "verify" },
  { href: "/saved/", label: "Saved", short: "Saved", icon: "saved" },
  { href: "/dashboard/", label: "Dashboard", short: "Stats", icon: "stats" },
] as const;

function strip(p: string) {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

export function isActive(pathname: string, href: string): boolean {
  const p = strip(pathname);
  const h = strip(href);
  return h === "/" ? p === "/" : p === h || p.startsWith(`${h}/`);
}

function Icon({ name }: { name: (typeof NAV)[number]["icon"] }) {
  const common = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, "aria-hidden": true } as const;
  switch (name) {
    case "board":
      return (
        <svg {...common}>
          <path d="M4 7h16M4 12h16M4 17h16" strokeDasharray="2.5 2" />
          <circle cx="15" cy="12" r="2" fill="currentColor" stroke="none" />
        </svg>
      );
    case "cover":
      return (
        <svg {...common}>
          <path d="M3 16.5h18" strokeDasharray="3 2" />
          <path d="M4 6l4 3 3-2 4 6 2-1 2 4.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "radar":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <circle cx="12" cy="12" r="4.5" />
          <path d="M12 12l5.5-5.5" strokeLinecap="round" />
        </svg>
      );
    case "verify":
      return (
        <svg {...common}>
          <path d="M12 3l7 3v5.5c0 4.2-3 7.6-7 9-4-1.4-7-4.8-7-9V6l7-3Z" strokeLinejoin="round" />
          <path d="M8.8 12.2l2.2 2.2 4.4-4.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "saved":
      return (
        <svg {...common}>
          <path d="M3 9h18" strokeDasharray="3 2" />
          <path d="M5 19l4-6 3 2.5L17 9" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="17" cy="9" r="2" fill="currentColor" stroke="none" />
        </svg>
      );
    case "stats":
      return (
        <svg {...common}>
          <path d="M5 19V11M10 19V5M15 19v-6M20 19V8" strokeLinecap="round" />
        </svg>
      );
  }
}

export function TopNav() {
  const pathname = usePathname() ?? "/";
  return (
    <nav aria-label="Main" className="hidden items-center gap-1 md:flex">
      {[...NAV, { href: "/how-it-works/", label: "How it works", short: "How", icon: "board" as const }].map((n) => {
        const on = isActive(pathname, n.href);
        return (
          <Link
            key={n.href}
            href={n.href}
            aria-current={on ? "page" : undefined}
            className={cx(
              "relative rounded-lg px-3 py-1.5 text-sm font-semibold transition-colors",
              "after:absolute after:inset-x-3 after:-bottom-[9px] after:h-[2px] after:origin-left after:bg-crash after:transition-transform after:duration-300",
              on ? "text-nylon after:scale-x-100" : "text-nylon/60 after:scale-x-0 hover:text-nylon",
            )}
          >
            {n.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function BottomNav() {
  const pathname = usePathname() ?? "/";
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface/95 backdrop-blur md:hidden"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
    >
      <ul className="mx-auto grid max-w-md grid-cols-6">
        {NAV.map((n) => {
          const on = isActive(pathname, n.href);
          return (
            <li key={n.href}>
              <Link
                href={n.href}
                aria-current={on ? "page" : undefined}
                className={cx(
                  "flex flex-col items-center gap-0.5 py-2 text-[11px] font-semibold",
                  on ? "text-ink" : "text-muted",
                )}
              >
                <span className={cx("rounded-full px-3 py-0.5", on && "bg-accent-soft text-accent-ink")}>
                  <Icon name={n.icon} />
                </span>
                {n.short}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
