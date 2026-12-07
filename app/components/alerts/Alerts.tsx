"use client";

import { useCallback, useEffect, useState } from "react";
import { useNow } from "@/components/hooks";
import { useData } from "@/components/providers";
import { useClientValue } from "@/components/useClientValue";
import { Badge, Button, Card, InfoNote, Segmented, Sheet, cx } from "@/components/ui";
import {
  ALERTS_EVENT,
  type AlertCondition,
  type AlertTarget,
  MAX_ALERTS,
  type OddsAlert,
  type OddsSource,
  alertState,
  conditionLabel,
  loadAlerts,
  newAlertId,
  saveAlerts,
  targetLabel,
} from "@/lib/alerts";
import type { Asset, Direction, LevelQuote } from "@/lib/data";
import { isoSeconds, level as fmtLevel, pct, utc } from "@/lib/format";

export const ALERTS_ONLY_WHILE_OPEN =
  "Alerts are kept in this browser only and checked about every 30 seconds while an Airbag tab is open. Close every tab and nothing is checked; nothing is sent to a server.";

/** Asks for notification permission (only ever from a click). */
export async function askNotificationPermission(): Promise<NotificationPermission | "unsupported"> {
  try {
    if (typeof Notification === "undefined") return "unsupported";
    if (Notification.permission === "default") return await Notification.requestPermission();
    return Notification.permission;
  } catch {
    return "unsupported";
  }
}

function permissionNow(): NotificationPermission | "unsupported" {
  try {
    return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
  } catch {
    return "unsupported";
  }
}

/** The stored alerts, kept in step with this tab's and other tabs' changes. */
export function useAlerts(): [OddsAlert[], (next: OddsAlert[]) => boolean] {
  const [list, setList] = useState<OddsAlert[]>([]);
  useEffect(() => {
    const read = () => setList(loadAlerts());
    read();
    window.addEventListener(ALERTS_EVENT, read);
    window.addEventListener("storage", read);
    return () => {
      window.removeEventListener(ALERTS_EVENT, read);
      window.removeEventListener("storage", read);
    };
  }, []);
  const save = useCallback((next: OddsAlert[]) => {
    setList(next);
    return saveAlerts(next);
  }, []);
  return [list, save];
}

type Kind = "odds" | "touched" | "paid";

/** "Alert me" for a listed level, from its board row. */
export function AlertSheet({ q, onClose }: { q: LevelQuote | null; onClose: () => void }) {
  return (
    <Sheet open={q !== null} onClose={onClose} title={q ? `Alert me: ${q.rung.asset} ${q.rung.direction === "up" ? "▲" : "▼"} ${fmtLevel(q.rung.asset, q.rung.barrier)}` : ""}>
      {q ? <AlertForm key={q.rung.id} q={q} onDone={onClose} /> : null}
    </Sheet>
  );
}

function AlertForm({ q, onDone }: { q: LevelQuote; onDone: () => void }) {
  const { kind: dataKind } = useData();
  const [list, save] = useAlerts();
  const [kind, setKind] = useState<Kind>("odds");
  const [source, setSource] = useState<OddsSource>("market");
  const current = source === "market" ? q.marketOdds : q.historicalOdds;
  const [cmp, setCmp] = useState<"above" | "below">("above");
  const [threshold, setThreshold] = useState(() => String(Math.min(99, Math.max(1, Math.round(q.marketOdds * 100) + 5))));
  const [err, setErr] = useState<string | null>(null);
  const t = Number(threshold);
  const target: AlertTarget = { type: "rung", rung: q.rung.id, asset: q.rung.asset, direction: q.rung.direction, level: q.rung.barrier, endsAt: q.rung.endsAt };

  function submit() {
    let when: AlertCondition;
    if (kind === "odds") {
      if (!Number.isFinite(t) || t <= 0 || t >= 100) return setErr("Pick a threshold between 1% and 99%.");
      when = { kind: "odds", source, cmp, threshold: t / 100 };
    } else when = { kind };
    if (list.length >= MAX_ALERTS) return setErr(`At most ${MAX_ALERTS} alerts; delete one first.`);
    const ok = save([...list, { id: newAlertId(), target, when, createdAt: Math.floor(Date.now() / 1000), firedAt: null }]);
    if (!ok) return setErr("This browser does not allow local storage here (a private window?), so the alert cannot be kept.");
    // asked on this click only, never on page load; the alert is kept whatever the answer (or none)
    void askNotificationPermission();
    onDone();
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 rounded-xl border border-line bg-surface-2 p-3 text-sm">
        <div>
          <div className="text-xs text-muted">Market odds now</div>
          <div className="num font-semibold">{pct(q.marketOdds)}</div>
        </div>
        <div>
          <div className="text-xs text-muted">Historical odds now</div>
          <div className="num font-semibold">{pct(q.historicalOdds)}</div>
        </div>
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-semibold">Tell me when</legend>
        {(
          [
            ["odds", "The odds pass a threshold"],
            ["touched", "A print touches the level"],
            ...(dataKind === "live" ? ([["paid", "A claim on this level is paid"]] as const) : []),
          ] as const
        ).map(([k, label]) => (
          <label key={k} className="flex items-center gap-2 text-sm">
            <input type="radio" name="alert-kind" className="h-4 w-4 accent-[var(--accent)]" checked={kind === k} onChange={() => setKind(k)} />
            {label}
          </label>
        ))}
      </fieldset>
      {kind === "odds" ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Segmented size="sm" label="Which odds" value={source} onChange={setSource} options={[{ value: "market", label: "Market" }, { value: "historical", label: "Historical" }]} />
          <Segmented size="sm" label="Direction" value={cmp} onChange={setCmp} options={[{ value: "above", label: "rise to" }, { value: "below", label: "fall to" }]} />
          <label className="flex items-center gap-1">
            <input
              aria-label="Threshold (%)"
              inputMode="decimal"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
              className="num h-8 w-16 rounded-lg border border-line-strong bg-surface px-2 text-right"
            />
            %
          </label>
          <span className="text-xs text-muted">now {pct(current)}</span>
        </div>
      ) : null}
      <InfoNote>{ALERTS_ONLY_WHILE_OPEN} Your browser asks once whether Airbag may show notifications; without them you still get the in-page message.</InfoNote>
      {err ? <p className="text-sm text-bad">{err}</p> : null}
      <Button variant="primary" className="w-full" onClick={submit}>
        Save alert
      </Button>
    </div>
  );
}

/** The viewer's alerts (Hit Board), with a form to watch any price level. */
export function MyAlerts({ asset, defaultEnd }: { asset: Asset; defaultEnd: number | null }) {
  const [list, save] = useAlerts();
  const initial = useClientValue(permissionNow, "unsupported");
  const [asked, setAsked] = useState<NotificationPermission | "unsupported" | null>(null);
  const perm = asked ?? initial;
  const now = useNow(30_000) ?? 0;

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 sm:px-5">
        <h2 className="font-semibold">Your alerts</h2>
        <div className="flex items-center gap-2">
          {perm === "granted" ? (
            <Badge tone="good">Notifications on</Badge>
          ) : perm === "denied" ? (
            <Badge tone="warn">Notifications blocked: in-page only</Badge>
          ) : perm === "default" ? (
            <Button size="sm" onClick={() => void askNotificationPermission().then(setAsked)}>
              Allow notifications
            </Button>
          ) : (
            <Badge>In-page only</Badge>
          )}
        </div>
      </div>
      {list.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted sm:px-5">
          No alerts yet. Use the bell on any level, or watch a price level below.
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {list.map((a) => {
            const s = alertState(a, now);
            return (
              <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm sm:px-5">
                <span className="num font-semibold">{targetLabel(a.target)}</span>
                <span className="text-ink-2">{conditionLabel(a.when)}</span>
                {a.lastSeen != null && s === "armed" ? <span className="num text-xs text-muted">last {pct(a.lastSeen)}</span> : null}
                <span className="ml-auto flex items-center gap-2">
                  <Badge tone={s === "armed" ? "accent" : s === "fired" ? "good" : "neutral"}>
                    {s === "armed" ? "Watching" : s === "fired" ? `Fired ${isoSeconds(a.firedAt!).slice(11, 16)} UTC` : "Window ended"}
                  </Badge>
                  {s === "fired" && now < a.target.endsAt ? (
                    <button type="button" className="font-semibold text-info hover:underline" onClick={() => save(list.map((x) => (x.id === a.id ? { ...x, firedAt: null } : x)))}>
                      Re-arm
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="font-semibold text-muted hover:text-bad"
                    aria-label={`Delete alert ${targetLabel(a.target)}`}
                    onClick={() => save(list.filter((x) => x.id !== a.id))}
                  >
                    Delete
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <details className="border-t border-line px-4 py-3 sm:px-5">
        <summary className="cursor-pointer text-sm font-semibold text-info">Watch a price level</summary>
        <LevelForm asset={asset} defaultEnd={defaultEnd} list={list} save={save} />
      </details>
      <p className="border-t border-line px-4 py-3 text-xs text-muted sm:px-5">{ALERTS_ONLY_WHILE_OPEN}</p>
    </Card>
  );
}

function LevelForm({ asset, defaultEnd, list, save }: { asset: Asset; defaultEnd: number | null; list: OddsAlert[]; save: (l: OddsAlert[]) => boolean }) {
  const { kind: dataKind } = useData();
  const [dir, setDir] = useState<Direction>("down");
  const [lvl, setLvl] = useState("");
  const [kind, setKind] = useState<"touched" | "odds">("touched");
  const [threshold, setThreshold] = useState("20");
  const [end, setEnd] = useState(() => (defaultEnd ? isoSeconds(defaultEnd).slice(0, 10) : ""));
  const [msg, setMsg] = useState<{ bad: boolean; text: string } | null>(null);

  function submit() {
    const level = Number(lvl);
    const endsAt = Math.floor(Date.parse(`${end}T00:00:00Z`) / 1000);
    if (!Number.isFinite(level) || level <= 0) return setMsg({ bad: true, text: "Enter a level in USD." });
    if (!Number.isFinite(endsAt) || endsAt <= Date.now() / 1000) return setMsg({ bad: true, text: "Pick a future end date (00:00 UTC)." });
    const t = Number(threshold);
    if (kind === "odds" && (!Number.isFinite(t) || t <= 0 || t >= 100)) return setMsg({ bad: true, text: "Pick a threshold between 1% and 99%." });
    if (list.length >= MAX_ALERTS) return setMsg({ bad: true, text: `At most ${MAX_ALERTS} alerts; delete one first.` });
    const when: AlertCondition = kind === "odds" ? { kind: "odds", source: "historical", cmp: "above", threshold: t / 100 } : { kind: "touched" };
    const ok = save([...list, { id: newAlertId(), target: { type: "level", asset, direction: dir, level, endsAt }, when, createdAt: Math.floor(Date.now() / 1000), firedAt: null }]);
    setMsg(ok ? { bad: false, text: `Watching ${asset} ${level.toLocaleString("en-US")} until ${utc(endsAt)}.` } : { bad: true, text: "This browser does not allow local storage here, so the alert cannot be kept." });
    if (ok) {
      setLvl("");
      void askNotificationPermission();
    }
  }

  return (
    <form
      className="mt-3 flex flex-wrap items-end gap-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <span className="font-semibold">{asset}</span>
      <Segmented size="sm" label="Direction" value={dir} onChange={setDir} options={[{ value: "down", label: "▼ falls to" }, { value: "up", label: "▲ rises to" }]} />
      <label className="text-xs text-muted">
        Level (USD)
        <input value={lvl} onChange={(e) => setLvl(e.target.value)} inputMode="decimal" className="num mt-1 block h-8 w-28 rounded-lg border border-line-strong bg-surface px-2 text-sm text-ink" />
      </label>
      <label className="text-xs text-muted">
        Until (UTC)
        <input type="date" value={end} onChange={(e) => setEnd(e.target.value)} className="num mt-1 block h-8 rounded-lg border border-line-strong bg-surface px-2 text-sm text-ink" />
      </label>
      <Segmented
        size="sm"
        label="Tell me when"
        value={kind}
        onChange={setKind}
        options={[
          { value: "touched", label: "touched" },
          ...(dataKind === "live" ? [{ value: "odds" as const, label: "historical odds ≥" }] : []),
        ]}
      />
      {kind === "odds" ? (
        <label className="flex items-center gap-1">
          <input aria-label="Threshold (%)" value={threshold} onChange={(e) => setThreshold(e.target.value)} inputMode="decimal" className="num h-8 w-14 rounded-lg border border-line-strong bg-surface px-2 text-right" />%
        </label>
      ) : null}
      <Button size="sm" type="submit" disabled={!lvl.trim()}>
        Watch
      </Button>
      {msg ? <p className={cx("w-full text-xs", msg.bad ? "text-bad" : "text-ink-2")}>{msg.text}</p> : null}
    </form>
  );
}

/** The bell on a board row. */
export function AlertBell({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title="Alert me" className="rounded-lg p-1 text-muted hover:bg-surface-2 hover:text-ink">
      <svg aria-hidden width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16Z" strokeLinejoin="round" />
        <path d="M10 20.5a2 2 0 0 0 4 0" strokeLinecap="round" />
      </svg>
    </button>
  );
}
