// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { boardsOf, windowKind } from "@/components/board/HitBoard";
import type { Rung } from "@/lib/data";
import { EVENT_KINDS, eventNote, eventsInWindow } from "@/lib/events";

// The active devnet tables' events as /v1/tables served them on 7 Dec 2026 (ts as decimal strings, 0 = empty).
const EVENTS = [
  { ts: "1796842800", assetMask: 7, addonBps: 33 },
  { ts: "1796909400", assetMask: 7, addonBps: 34 },
  ...Array.from({ length: 6 }, () => ({ ts: "0", assetMask: 0, addonBps: 0 })),
];
const FOMC = 1796842800;
const CPI = 1796909400;
const NOW = 1796680000; // Mon 7 Dec 2026, 21:46 UTC
const SOL = 0;
const BTC = 1;

describe("scheduled events on the Hit Board", () => {
  it("names every event time staged from tables/events.json", () => {
    const file = JSON.parse(readFileSync(path.resolve(__dirname, "..", "..", "tables", "events.json"), "utf8")) as {
      events: { kind: string; utc: string }[];
    };
    const fromFile = Object.fromEntries(file.events.map((e) => [Date.parse(e.utc) / 1000, e.kind]));
    expect(EVENT_KINDS).toEqual(fromFile);
  });

  it("keeps the asset's events inside [now, end], earliest first", () => {
    const fomcBoard = eventsInWindow(EVENTS, BTC, NOW, FOMC + 2 * 3600);
    expect(fomcBoard).toEqual([{ ts: FOMC, kind: "FOMC", addonBps: 33 }]);
    expect(eventsInWindow(EVENTS, SOL, NOW, CPI + 2 * 3600).map((e) => e.kind)).toEqual(["FOMC", "CPI"]);
    // past events no longer price; other assets' masks do not apply; empty slots never match
    expect(eventsInWindow(EVENTS, BTC, FOMC + 1, FOMC + 2 * 3600)).toEqual([]);
    expect(eventsInWindow([{ ts: 1796842800n, assetMask: 0b001, addonBps: 10 }], BTC, NOW, FOMC + 60)).toEqual([]);
    expect(eventsInWindow([{ ts: 1796850000, assetMask: 0b010, addonBps: 10 }], BTC, NOW, 1796850000)[0]!.kind).toBe("Scheduled event");
  });

  it("says game day, the add-on and the sales pause", () => {
    const n = eventNote(eventsInWindow(EVENTS, BTC, NOW, FOMC + 2 * 3600), FOMC + 2 * 3600, 300, NOW)!;
    expect(n).toEqual({
      gameDay: true,
      title: "FOMC Wed 9 Dec, 19:00 UTC inside this window",
      detail: ["price includes a +0.33% event add-on (of cover)", "sales pause 5 min either side"],
      pausedNow: null,
    });
    // the year-end window holds both: the add-on is the larger one, and it is not a game-day board
    const y = eventNote(eventsInWindow(EVENTS, BTC, NOW, 1798761600), 1798761600, 300, NOW)!;
    expect(y.gameDay).toBe(false);
    expect(y.title).toBe("FOMC Wed 9 Dec, 19:00 UTC and CPI Thu 10 Dec, 13:30 UTC inside this window");
    expect(y.detail[0]).toBe("price includes a +0.34% event add-on (of cover), the largest of them");
    // inside the lock
    expect(eventNote(eventsInWindow(EVENTS, BTC, FOMC - 120, FOMC + 7200), FOMC + 7200, 300, FOMC - 120)!.pausedNow?.kind).toBe("FOMC");
    expect(eventNote([], FOMC, 300, NOW)).toBeNull();
  });

  it("splits a ladder into one board per window end, open boards only", () => {
    const r = (id: string, endsAt: number) => ({ id, endsAt }) as Rung;
    const list = [r("y1", 1798761600), r("f1", FOMC + 7200), r("y2", 1798761600), r("old", NOW - 60)];
    expect(boardsOf(list, NOW).map((b) => [b.endsAt, b.rungs.map((x) => x.id)])).toEqual([
      [FOMC + 7200, ["f1"]],
      [1798761600, ["y1", "y2"]],
    ]);
    // nothing open: the latest board still shows (its rows say the window ended)
    expect(boardsOf([r("old", NOW - 60)], NOW).map((b) => b.endsAt)).toEqual([NOW - 60]);
  });

  it("names each window: year-end, event, daily, to Monday", () => {
    const live = { deployment: { tables: { params: { events: EVENTS.map((e) => ({ ...e, ts: BigInt(e.ts) })) } } } };
    const r = (endsAt: number, createdAt: number, withTables = false) => ({ asset: "BTC", endsAt, createdAt, ...(withTables ? { live } : {}) }) as unknown as Rung;
    expect(windowKind(1798761600, [r(1798761600, NOW - 30 * 86_400)])).toBe("year-end");
    expect(windowKind(FOMC + 7200, [r(FOMC + 7200, NOW, true)])).toBe("event");
    expect(windowKind(CPI + 7200, [r(CPI + 7200, NOW, true)])).toBe("event");
    expect(windowKind(1796688000, [r(1796688000, 1796688000 - 86_400, true)])).toBe("daily"); // Tue 8 Dec 00:00, listed a day before
    expect(windowKind(1797206400, [r(1797206400, NOW - 6 * 86_400)])).toBe("weekend"); // Mon 14 Dec 00:00
    expect(windowKind(1796950000, [r(1796950000, NOW - 5 * 86_400)])).toBe("other");
  });
});
