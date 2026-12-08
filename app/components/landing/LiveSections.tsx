"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useNow } from "@/components/hooks";
import styles from "./landing.module.css";

const API = (process.env.NEXT_PUBLIC_INDEXER_URL ?? "").replace(/\/$/, "") || null;
const EXPLORER = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

async function getJson<T>(path: string): Promise<T | null> {
  if (!API) return null;
  try {
    const r = await fetch(`${API}${path}`, { cache: "no-store" });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

function useApi<T>(path: string): { data: T | null; done: boolean } {
  const [state, set] = useState<{ data: T | null; done: boolean }>({ data: null, done: false });
  useEffect(() => {
    let live = true;
    void getJson<T>(path).then((data) => live && set({ data, done: true }));
    return () => {
      live = false;
    };
  }, [path]);
  return state;
}

const money = (n: number, d = 0) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const levelText = (asset: string, level: number) => `${asset} ${asset === "SOL" ? "$" + money(level, 2) : "$" + money(level)}`;
const ends = (ts: number) =>
  new Date(ts * 1000).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC", hour12: false }) + " UTC";

interface OddsRung {
  rung: string;
  asset: string;
  direction: "up" | "down";
  level: number;
  windowEnd: number;
  sellable: boolean;
  touched?: boolean;
  anchor: { touchOdds: number } | null;
  poolOdds: { touchOdds: number } | null;
}

function Unavailable({ children }: { children: React.ReactNode }) {
  return <p className={`${styles.note} label`}>{children}</p>;
}

/** 01: a handful of live, sellable levels from the public odds API. */
export function LiveLadder() {
  const { data, done } = useApi<{ rungs: OddsRung[] }>("/v1/odds");
  const rows = (data?.rungs ?? [])
    .filter((r) => r.sellable && !r.touched)
    .sort((a, b) => a.windowEnd - b.windowEnd || a.level - b.level)
    .slice(0, 5);
  if (!done) return <div className={styles.ladderSkeleton} aria-hidden />;
  if (!rows.length) return <Unavailable>Live levels are unavailable right now. The Hit Board shows every window.</Unavailable>;
  return (
    <table className={styles.ladder}>
      <caption className="sr-only">Levels selling now (devnet)</caption>
      <thead>
        <tr>
          <th scope="col" className="label">Level</th>
          <th scope="col" className="label">Window ends</th>
          <th scope="col" className="label">Touch odds</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const odds = r.anchor?.touchOdds ?? r.poolOdds?.touchOdds ?? null;
          return (
            <tr key={r.rung}>
              <th scope="row">
                <span className={styles.dir} data-dir={r.direction} aria-hidden>
                  {r.direction === "up" ? "▲" : "▼"}
                </span>{" "}
                {levelText(r.asset, r.level)}
                <span className="sr-only">{r.direction === "up" ? " or above" : " or below"}</span>
              </th>
              <td className="num">{ends(r.windowEnd)}</td>
              <td className="num">{odds === null ? "—" : `${(odds * 100).toFixed(1)}%`}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

interface Payout {
  claim: string;
  signature: string;
  block_time: number;
  publish_time: number;
  cover: number;
  price_e18: string;
  rung: string;
}

const KNOWN: { asset: string; price: string; level: string; latency: number; claim: string; signature: string }[] = [
  { asset: "BTC", price: "47,249.12", level: "≤ $47,250", latency: 8, claim: "Fg5zfsKwbo17DRgtPWEt95C7VgPFFG5xFoCPuZD6AyV7", signature: "3a8aGsC5thzajTxszdpmH1PqNFUrStenWYZJxMPfCXbY4idFuHqjk8k99esDwv7NtcAf2F8UxyLHgNuckPy4R3yg" },
  { asset: "SOL", price: "61.2386", level: "≤ $61.25", latency: 18, claim: "AnKo2a7T8pJvUmYR7j6XopiCAVNES7c2gFubiiSmvXCg", signature: "3umhEmvAhVvroauwQ5riKipS2uefKLfHDKFtQhevV83mWT7s6hTASZgjrR6oP1wu1fdq33PjgQRUcHGZ1SbQLSjP" },
];

/** 04: the real payouts, newest first; the two verified ones are the fallback if the API is down. */
export function PayoutRows() {
  const { data, done } = useApi<{ payouts: Payout[] }>("/v1/payouts");
  const live = data?.payouts ?? [];
  const rows =
    live.length > 0
      ? live.map((p) => {
          const k = KNOWN.find((x) => x.claim === p.claim);
          return {
            key: p.signature,
            what: k ? `${k.asset} ${k.level}` : `Claim ${p.claim.slice(0, 4)}…`,
            print: k?.price ?? (Number(BigInt(p.price_e18) / 10n ** 14n) / 1e4).toLocaleString("en-US"),
            latency: p.block_time - p.publish_time,
            cover: p.cover / 1e6,
            claim: p.claim,
            signature: p.signature,
          };
        })
      : KNOWN.map((k) => ({ key: k.signature, what: `${k.asset} ${k.level}`, print: k.price, latency: k.latency, cover: 10, claim: k.claim, signature: k.signature }));
  return (
    <>
      <ul className={styles.payouts}>
        {rows.map((r) => (
          <li key={r.key} className={styles.payout}>
            <span className={styles.payoutWhat}>{r.what}</span>
            <span className="label">printed {r.print}</span>
            <span className={`${styles.latency} num`}>+{r.latency} s</span>
            <span className="label">${money(r.cover)} paid</span>
            <span className={styles.payoutLinks}>
              <Link href={`/verify/live/?claim=${r.claim}`}>Verify</Link>
              <a href={EXPLORER(r.signature)}>Explorer</a>
            </span>
          </li>
        ))}
      </ul>
      {done && live.length === 0 ? <Unavailable>Live payouts are unavailable right now; these two are verified on devnet.</Unavailable> : null}
    </>
  );
}

interface TablesReport {
  active?: { params?: { events?: { ts: string; assetMask: number; addonBps: number }[] } };
}

const EVENT_NAMES: Record<string, string> = { "1796842800": "FOMC statement", "1796909400": "US CPI" };

/** Game day: the scheduled prints in the on-chain tables and the live windows that end after them. */
export function GameDay() {
  const tables = useApi<TablesReport>("/v1/tables");
  const odds = useApi<{ rungs: OddsRung[] }>("/v1/odds");
  const now = useNow(60_000) ?? 0;
  const events = (tables.data?.active?.params?.events ?? [])
    .filter((e) => Number(e.ts) > 0)
    .map((e) => ({ ts: Number(e.ts), name: EVENT_NAMES[e.ts] ?? "Scheduled print", addon: e.addonBps }));
  const shown = events.length
    ? events
    : [
        { ts: 1796842800, name: "FOMC statement", addon: 33 },
        { ts: 1796909400, name: "US CPI", addon: 34 },
      ];
  return (
    <ul className={styles.events}>
      {shown.map((e) => {
        const windows = (odds.data?.rungs ?? []).filter((r) => r.windowEnd > e.ts && r.windowEnd - e.ts <= 3 * 3600);
        return (
          <li key={e.ts} className={styles.event} data-past={e.ts < now ? "1" : undefined}>
            <span className="label">{e.ts < now ? "Printed" : "Prints"}</span>
            <span className={styles.eventName}>{e.name}</span>
            <span className="num">{ends(e.ts)}</span>
            <span className="label">
              {windows.length ? `${windows.length} windows close 2 h later` : "Windows close 2 h later"} · +{(e.addon / 100).toFixed(2)}% event add-on
            </span>
          </li>
        );
      })}
    </ul>
  );
}
