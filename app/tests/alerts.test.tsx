import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlertSheet, MyAlerts } from "@/components/alerts/Alerts";
import { AlertToasts } from "@/components/alerts/AlertWatcher";
import { Providers } from "@/components/providers";
import { observeFromIndexer } from "@/lib/alertSources";
import { ALERTS_KEY, type OddsAlert, alertState, applyPoll, evaluate, loadAlerts, saveAlerts } from "@/lib/alerts";
import type { LevelQuote, Rung } from "@/lib/data";

const COMPLIANCE = { version: "test", termsSha256: "t".repeat(64), riskSha256: "r".repeat(64) };
const NOW = 1_796_680_000;
const END = 1_798_761_600;
const RUNG = "5G8QqWPStB3sxYP1tLHh7C1dU49Qkdq3btmYqnhQPf63";

const alert = (when: OddsAlert["when"], extra: Partial<OddsAlert> = {}): OddsAlert => ({
  id: "a1",
  target: { type: "rung", rung: RUNG, asset: "BTC", direction: "down", level: 45_500, endsAt: END },
  when,
  createdAt: NOW - 60,
  firedAt: null,
  ...extra,
});
const obs = (o: Partial<{ marketOdds: number | null; historicalOdds: number | null; throughNow: boolean | null; touchedAt: number | null; paidAt: number | null }>) => ({
  marketOdds: null,
  historicalOdds: null,
  throughNow: false,
  touchedAt: null,
  paidAt: null,
  ...o,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("alert rules", () => {
  it("fires an odds alert when the chosen odds pass the threshold, once", () => {
    const up = alert({ kind: "odds", source: "market", cmp: "above", threshold: 0.3 });
    expect(evaluate(up, obs({ marketOdds: 0.29 }), NOW).fire).toBe(false);
    const hit = evaluate(up, obs({ marketOdds: 0.31 }), NOW);
    expect(hit).toMatchObject({ fire: true, seen: 0.31 });
    expect(hit.text).toBe("BTC ▼ $45,500: market odds are 31% (your alert: above 30%).");
    const down = alert({ kind: "odds", source: "historical", cmp: "below", threshold: 0.1 });
    expect(evaluate(down, obs({ historicalOdds: 0.12, marketOdds: 0.01 }), NOW).fire).toBe(false);
    expect(evaluate(down, obs({ historicalOdds: 0.1 }), NOW).fire).toBe(true);
    // unknown odds never fire; a touch fires any odds alert
    expect(evaluate(up, obs({}), NOW).fire).toBe(false);
    expect(evaluate(down, obs({ throughNow: true }), NOW).text).toBe("BTC ▼ $45,500 was touched.");
    // one-shot, and nothing after the window
    expect(evaluate({ ...up, firedAt: NOW - 1 }, obs({ marketOdds: 0.9 }), NOW).fire).toBe(false);
    expect(alertState(up, END)).toBe("ended");
    expect(evaluate(up, obs({ marketOdds: 0.9 }), END).fire).toBe(false);
  });

  it("fires on a touch or a payout after the alert was set, never on an older one", () => {
    const created = NOW - 60;
    expect(evaluate(alert({ kind: "touched" }), obs({ throughNow: true }), NOW).fire).toBe(true);
    expect(evaluate(alert({ kind: "touched" }), obs({ throughNow: null }), NOW).fire).toBe(false);
    // a level stays on sale after a touch: a proof from before the alert does not fire it
    expect(evaluate(alert({ kind: "touched" }), obs({ touchedAt: created - 1 }), NOW).fire).toBe(false);
    expect(evaluate(alert({ kind: "touched" }), obs({ touchedAt: created + 5 }), NOW).fire).toBe(true);
    expect(evaluate(alert({ kind: "odds", source: "market", cmp: "above", threshold: 0.5 }), obs({ touchedAt: created - 1, marketOdds: 0.2 }), NOW).fire).toBe(false);
    expect(evaluate(alert({ kind: "paid" }), obs({ paidAt: created - 1 }), NOW).fire).toBe(false);
    expect(evaluate(alert({ kind: "paid" }), obs({ paidAt: created + 1 }), NOW).text).toBe("A claim on BTC ▼ $45,500 was paid.");
  });

  it("stamps fired alerts and keeps the last value seen", () => {
    const list = [alert({ kind: "odds", source: "market", cmp: "above", threshold: 0.5 }), alert({ kind: "touched" }, { id: "a2" })];
    const r = applyPoll(list, () => obs({ marketOdds: 0.4, throughNow: true }), NOW);
    expect(r.fired.map((f) => f.alert.id)).toEqual(["a1", "a2"]); // a touch fires the odds alert too
    const r2 = applyPoll([alert({ kind: "odds", source: "market", cmp: "above", threshold: 0.5 })], () => obs({ marketOdds: 0.4 }), NOW);
    expect(r2.fired).toEqual([]);
    expect(r2.list[0]!.lastSeen).toBe(0.4);
    expect(applyPoll(list, () => null, NOW).list).toEqual(list);
  });
});

describe("alert storage", () => {
  it("round-trips through localStorage and drops what is not an alert", () => {
    expect(saveAlerts([alert({ kind: "touched" })])).toBe(true);
    expect(loadAlerts()).toHaveLength(1);
    localStorage.setItem(ALERTS_KEY, JSON.stringify([{ id: "x" }, alert({ kind: "paid" }, { id: "ok" })]));
    expect(loadAlerts().map((a) => a.id)).toEqual(["ok"]);
    localStorage.setItem(ALERTS_KEY, "not json");
    expect(loadAlerts()).toEqual([]);
  });

  it("survives a storage that throws on every access", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    expect(loadAlerts()).toEqual([]);
    expect(saveAlerts([alert({ kind: "touched" })])).toBe(false);
  });
});

describe("observations from the indexer", () => {
  const answers: Record<string, { status: number; body: unknown }> = {
    "/v1/odds": {
      status: 200,
      body: {
        spot: { BTC: { price: 47_900 }, SOL: { price: 130 } },
        rungs: [{ rung: RUNG, poolOdds: { touchOdds: 0.34 }, historical: { touchOdds: 0.41 }, touched: false, lastProvenTouchAt: 1_796_600_000 }],
      },
    },
    "/v1/payouts?limit=500": { status: 200, body: { payouts: [{ rung: RUNG, block_time: 1_796_600_020 }, { rung: RUNG, block_time: 1_796_500_000 }] } },
  };
  const fake = (a: Record<string, { status: number; body: unknown }>, seen: string[] = []) =>
    (async (url: string | URL | Request) => {
      const path = String(url).replace("https://idx.example", "");
      seen.push(path);
      // exact path, else the longest key it starts with
      const prefix = Object.keys(a)
        .filter((k) => path.startsWith(k) && k.includes("?"))
        .sort((x, y) => y.length - x.length)[0];
      const hit = a[path] ?? (prefix ? a[prefix] : undefined) ?? { status: 404, body: { error: "not found" } };
      return new Response(JSON.stringify(hit.body), { status: hit.status });
    }) as typeof fetch;

  it("reads pool and historical odds, touches, payouts and level quotes", async () => {
    const level = alert({ kind: "odds", source: "historical", cmp: "above", threshold: 0.2 }, { id: "l1", target: { type: "level", asset: "BTC", direction: "up", level: 50_000, endsAt: END } });
    const reachedLevel = alert({ kind: "odds", source: "historical", cmp: "above", threshold: 0.2 }, { id: "l2", target: { type: "level", asset: "BTC", direction: "up", level: 47_000, endsAt: END } });
    const seen: string[] = [];
    const observe = await observeFromIndexer("https://idx.example", [alert({ kind: "paid" }), level, reachedLevel], {
      fetch: fake(
        {
          ...answers,
          "/v1/odds/quote?asset=BTC&level=50000": { status: 200, body: { historical: { touchOdds: 0.22 } } },
          "/v1/odds/quote?asset=BTC&level=47000": { status: 400, body: { error: "an up level must be above the spot (47900): this one is already reached" } },
        },
        seen,
      ),
    });
    expect(observe(alert({ kind: "paid" }).target)).toEqual({ marketOdds: 0.34, historicalOdds: 0.41, throughNow: false, touchedAt: 1_796_600_000, paidAt: 1_796_600_020 });
    expect(observe(level.target)).toEqual({ marketOdds: null, historicalOdds: 0.22, throughNow: false, touchedAt: null, paidAt: null });
    expect(observe(reachedLevel.target)).toMatchObject({ throughNow: true, historicalOdds: 1 });
    expect(seen.filter((p) => p.startsWith("/v1/odds/quote"))).toHaveLength(2);
  });

  it("falls back to /v1/rungs on an indexer without the odds API", async () => {
    const observe = await observeFromIndexer("https://idx.example", [alert({ kind: "touched" })], {
      fetch: fake({ "/v1/rungs?limit=1000": { status: 200, body: { rungs: [{ rung: RUNG, touchedAt: 1_796_000_000, pool: { touchOddsReflection: 0.5 } }] } } }),
    });
    expect(observe(alert({ kind: "touched" }).target)).toEqual({ marketOdds: 0.5, historicalOdds: null, throughNow: null, touchedAt: 1_796_000_000, paidAt: null });
  });
});

describe("alert UI", () => {
  const rung = { id: RUNG, asset: "BTC", direction: "down", barrier: 45_500, endsAt: END } as Rung;
  const q = { rung, marketOdds: 0.25, historicalOdds: 0.3 } as LevelQuote;

  it("saves an alert from a board row and asks for notification permission on that click only", async () => {
    const requestPermission = vi.fn(async () => "granted" as NotificationPermission);
    vi.stubGlobal("Notification", Object.assign(function Notification() {}, { permission: "default", requestPermission }));
    render(
      <Providers compliance={COMPLIANCE}>
        <AlertSheet q={q} onClose={() => undefined} />
      </Providers>,
    );
    expect(requestPermission).not.toHaveBeenCalled();
    expect(screen.getByText(/checked about every 30 seconds while an Airbag tab is open/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Threshold (%)"), { target: { value: "40" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save alert" }));
    });
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(loadAlerts()).toMatchObject([{ target: { type: "rung", rung: RUNG, level: 45_500 }, when: { kind: "odds", source: "market", cmp: "above", threshold: 0.4 }, firedAt: null }]);
  });

  it("lists alerts with their state, re-arms and deletes them", async () => {
    saveAlerts([alert({ kind: "touched" }, { firedAt: NOW }), alert({ kind: "paid" }, { id: "a2" })]);
    render(
      <Providers compliance={COMPLIANCE}>
        <MyAlerts asset="BTC" defaultEnd={END} />
      </Providers>,
    );
    const items = await screen.findAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText(/^Fired /)).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(items[0]!).getByRole("button", { name: "Re-arm" }));
    });
    expect(loadAlerts()[0]!.firedAt).toBeNull();
    await act(async () => {
      fireEvent.click(within(items[1]!).getByRole("button", { name: /Delete alert/ }));
    });
    expect(loadAlerts().map((a) => a.id)).toEqual(["a1"]);
  });

  it("shows a fired alert as an in-page toast", () => {
    const dismiss = vi.fn();
    render(<AlertToasts toasts={[{ id: "t", text: "BTC ▼ $45,500 was touched by a Pyth print." }]} onDismiss={dismiss} />);
    expect(screen.getByRole("status").textContent).toMatch(/Airbag alert.*was touched by a Pyth print/);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(dismiss).toHaveBeenCalledWith("t");
  });
});
