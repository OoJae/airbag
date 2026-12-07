"use client";

import { useEffect, useRef, useState } from "react";
import { useData } from "@/components/providers";
import { cx } from "@/components/ui";
import { observeFromIndexer } from "@/lib/alertSources";
import { ALERTS_EVENT, type AlertTarget, type Observation, type OddsAlert, alertState, applyPoll, loadAlerts, reached, saveAlerts } from "@/lib/alerts";
import type { DataSources } from "@/lib/data";
import { quoteLevel } from "@/lib/quote";

/** How often armed alerts are checked while a tab is open. */
export const ALERT_POLL_MS = 30_000;

interface Toast {
  id: string;
  text: string;
}

/** Shows a browser notification when the viewer allowed them; silently does nothing otherwise. */
async function notify(a: OddsAlert, text: string): Promise<void> {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const opts = { body: text, tag: `airbag-alert-${a.id}`, icon: "/icons/icon.svg" };
    // Android Chrome only shows notifications through a service worker registration
    const reg = await navigator.serviceWorker?.getRegistration?.().catch(() => undefined);
    if (reg) await reg.showNotification("Airbag alert", opts);
    else new Notification("Airbag alert", opts);
  } catch {
    /* notifications blocked or unsupported: the in-page toast still shows */
  }
}

/** Mock builds: the demo board's own quotes. */
async function observeMock(data: DataSources): Promise<(t: AlertTarget) => Observation | null> {
  const rungs = await data.market.listRungs();
  const now = Math.floor(Date.now() / 1000);
  return (t) => {
    const spot = data.priceFeed.latest(t.asset)?.price ?? null;
    if (spot === null) return null;
    if (t.type === "level") return { marketOdds: null, historicalOdds: null, throughNow: reached(t.direction, t.level, spot), touchedAt: null, paidAt: null };
    const r = rungs.find((x) => x.id === t.rung);
    if (!r) return null;
    const q = quoteLevel(r, spot, 10, now);
    return { marketOdds: q.marketOdds, historicalOdds: q.historicalOdds, throughNow: q.saleState === "touched", touchedAt: null, paidAt: null };
  };
}

/**
 * Mounted once in the layout: while this tab is open and at least one alert is armed, checks the alerts
 * every 30 s; a match shows an in-page toast and, if the viewer allowed it, a browser notification.
 * No alert means no polling at all.
 */
export function AlertWatcher() {
  const data = useData();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let alive = true;
    const schedule = (ms: number) => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void tick(), ms);
    };
    const tick = async () => {
      const now = Math.floor(Date.now() / 1000);
      const armed = loadAlerts().filter((a) => alertState(a, now) === "armed");
      if (armed.length) {
        try {
          const observe =
            data.kind === "live" && data.env.indexerUrl
              ? await observeFromIndexer(data.env.indexerUrl, armed, { spot: (a) => data.priceFeed.latest(a)?.price ?? null })
              : data.kind === "mock"
                ? await observeMock(data)
                : null;
          if (observe && alive) {
            // re-read: another tab (or the viewer) may have changed the list during the fetch
            const fresh = loadAlerts();
            const { list, fired } = applyPoll(fresh, observe, now);
            if (fired.length || list.some((a, i) => a !== fresh[i])) saveAlerts(list);
            for (const f of fired) {
              setToasts((t) => [...t.slice(-3), { id: `${f.alert.id}-${now}`, text: f.text }]);
              void notify(f.alert, f.text);
            }
          }
        } catch {
          /* the indexer did not answer: try again at the next poll */
        }
      }
      if (alive) schedule(ALERT_POLL_MS);
    };
    // check soon after the alerts change (a new alert, a re-arm), here or in another tab
    const onChange = () => schedule(800);
    window.addEventListener(ALERTS_EVENT, onChange);
    window.addEventListener("storage", onChange);
    schedule(1_500);
    return () => {
      alive = false;
      if (timer.current) clearTimeout(timer.current);
      window.removeEventListener(ALERTS_EVENT, onChange);
      window.removeEventListener("storage", onChange);
    };
  }, [data]);

  useEffect(() => {
    if (!toasts.length) return;
    const t = setTimeout(() => setToasts((l) => l.slice(1)), 12_000);
    return () => clearTimeout(t);
  }, [toasts]);

  return <AlertToasts toasts={toasts} onDismiss={(id) => setToasts((l) => l.filter((x) => x.id !== id))} />;
}

export function AlertToasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: string) => void }) {
  return (
    <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-20 z-50 flex flex-col items-center gap-2 px-4 md:bottom-6 md:items-end">
      {toasts.map((t) => (
        <div
          key={t.id}
          role="status"
          className={cx("pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-2xl border border-accent/50 bg-surface px-4 py-3 text-sm shadow-card")}
        >
          <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="mt-0.5 shrink-0 text-accent-ink">
            <path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16Z" strokeLinejoin="round" />
            <path d="M10 20.5a2 2 0 0 0 4 0" strokeLinecap="round" />
          </svg>
          <div className="min-w-0 flex-1">
            <div className="font-semibold">Airbag alert</div>
            <div className="text-ink-2">{t.text}</div>
          </div>
          <button type="button" onClick={() => onDismiss(t.id)} className="-mr-1 rounded-lg p-1 text-muted hover:bg-surface-2 hover:text-ink" aria-label="Dismiss">
            <svg width="14" height="14" viewBox="0 0 18 18" aria-hidden>
              <path d="M4 4l10 10M14 4L4 14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      ))}
    </div>
  );
}
