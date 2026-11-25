"use client";

import type { CheckResult } from "@/lib/pyth";
import { cx } from "@/components/ui";

export function ChecksTable({ checks, caption }: { checks: CheckResult[]; caption?: string }) {
  const passed = checks.filter((c) => c.pass).length;
  return (
    <div className="overflow-hidden rounded-2xl border border-line">
      <div className="flex items-center justify-between gap-3 border-b border-line bg-surface-2 px-4 py-2.5 text-sm">
        <span className="font-semibold">{caption ?? "Checks"}</span>
        <span className={cx("num font-semibold", passed === checks.length ? "text-good" : "text-bad")}>
          {passed}/{checks.length} pass
        </span>
      </div>
      <ul className="divide-y divide-line">
        {checks.map((c) => (
          <li key={c.id} className="grid gap-1 px-4 py-3 text-sm sm:grid-cols-[1.5rem_1fr]">
            <span
              aria-label={c.pass ? "pass" : "fail"}
              className={cx(
                "mt-0.5 flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-bold",
                c.pass ? "bg-up-soft text-good" : "bg-down-soft text-bad",
              )}
            >
              {c.pass ? "✓" : "✕"}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="font-semibold text-ink">{c.label}</span>
                <span className="text-[11px] text-muted">{c.source}</span>
              </div>
              <dl className="mt-1 grid gap-x-3 gap-y-0.5 text-xs sm:grid-cols-[5rem_1fr]">
                <dt className="text-muted">Expected</dt>
                <dd className="num break-all text-ink-2">{c.expected}</dd>
                <dt className="text-muted">Found</dt>
                <dd className={cx("num break-all", c.pass ? "text-ink" : "font-semibold text-bad")}>{c.actual}</dd>
              </dl>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
