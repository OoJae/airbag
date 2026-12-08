"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { LogoMark } from "@/components/shell/Logo";
import { ReflectionDiagram } from "@/components/how/ReflectionDiagram";
import type { AirbagScene } from "./airbagScene";
import { LiveLadder, PayoutRows, GameDay } from "./LiveSections";
import styles from "./landing.module.css";

/** Progress milestones of the deployment scene (0 → 1 over the pinned scroll). */
const TOUCH_AT = 0.32;
const FULL_AT = 0.58;
const FILL_FROM = 0.72;

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const expoOut = (x: number) => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * x));

/** The inflation for a scene progress: expo-out with a ~6 % overshoot that settles by FULL_AT. */
export function inflationAt(p: number): number {
  const u = clamp01((p - TOUCH_AT) / (FULL_AT - TOUCH_AT));
  return expoOut(u) * (1 + 0.065 * Math.sin(Math.PI * u));
}

/** The HUD clock: counts down to the touch, then up to the payout 8 s later (the real first payout). */
export function clockAt(p: number): { text: string; phase: "approach" | "touch" | "paid" } {
  if (p < TOUCH_AT) {
    const ms = Math.round((1 - p / TOUCH_AT) * 412);
    return { text: `T −00:00.${String(ms).padStart(3, "0")} s`, phase: "approach" };
  }
  const s = clamp01((p - TOUCH_AT) / (FULL_AT - TOUCH_AT)) * 8;
  if (s >= 8) return { text: "PAID  +8.000 s", phase: "paid" };
  return { text: `TOUCH +${s.toFixed(3)} s`, phase: "touch" };
}

// A price path that wanders down to the barrier (viewBox 0 0 1000 300, barrier at y = 220).
const PATH =
  "M0 60 L60 74 L110 52 L170 96 L220 84 L280 122 L330 110 L380 150 L430 132 L480 168 L530 156 L585 190 L630 176 L680 205 L720 198 L760 220";

export function Landing() {
  const stage = useRef<HTMLDivElement>(null);
  const pin = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const word = useRef<HTMLHeadingElement>(null);
  const clock = useRef<HTMLSpanElement>(null);
  const path = useRef<SVGPathElement>(null);
  const dot = useRef<SVGGElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const copy = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [glFailed, setGlFailed] = useState(false);

  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const small = window.matchMedia("(max-width: 640px)").matches;
    let scene: AirbagScene | null = null;
    let cleanup: (() => void) | undefined;
    let cancelled = false;

    const apply = (p: number) => {
      const inflate = inflationAt(p);
      scene?.setInflate(inflate);
      scene?.setZoom(clamp01((p - FILL_FROM) / (1 - FILL_FROM)) ** 2);
      if (word.current) word.current.style.fontStretch = `${(62 + 63 * clamp01(inflate)).toFixed(1)}%`;
      const c = clockAt(p);
      if (clock.current) {
        clock.current.textContent = c.text;
        clock.current.dataset.phase = c.phase;
      }
      if (path.current) {
        const len = path.current.getTotalLength();
        path.current.style.strokeDasharray = `${len}`;
        path.current.style.strokeDashoffset = `${len * (1 - clamp01(p / TOUCH_AT))}`;
      }
      if (dot.current) dot.current.dataset.on = p >= TOUCH_AT ? "1" : "0";
      if (fill.current) fill.current.style.opacity = `${clamp01((p - 0.86) / 0.14)}`;
      if (copy.current) copy.current.style.opacity = `${1 - clamp01((p - FILL_FROM) / 0.1)}`;
      if (root.current) root.current.dataset.hud = p >= 0.94 ? "light" : "dark";
    };

    (async () => {
      const { createAirbagScene } = await import("./airbagScene");
      if (cancelled || !canvas.current) return;
      scene = createAirbagScene(canvas.current, { lowPower: small });
      if (!scene) setGlFailed(true);
      const onResize = () => scene?.resize();
      window.addEventListener("resize", onResize);

      // render only while the stage is on screen and the tab is visible
      let visible = true;
      const io = new IntersectionObserver(([e]) => {
        visible = !!e?.isIntersecting;
        scene?.setActive(visible && !document.hidden && !reduce);
      });
      if (stage.current) io.observe(stage.current);
      const onVis = () => scene?.setActive(visible && !document.hidden && !reduce);
      document.addEventListener("visibilitychange", onVis);

      if (reduce) {
        // no pin, no scrub, no smooth scroll: the deployed state, still
        apply(FULL_AT);
        if (fill.current) fill.current.style.opacity = "0";
        // no scroll scene: the HUD prints ink on nylon past the stage
        const hudIo = new IntersectionObserver(([e]) => root.current && (root.current.dataset.hud = e?.isIntersecting ? "dark" : "light"), { rootMargin: "-60px 0px 0px 0px" });
        if (stage.current) hudIo.observe(stage.current);
        cleanup = () => {
          window.removeEventListener("resize", onResize);
          document.removeEventListener("visibilitychange", onVis);
          io.disconnect();
          hudIo.disconnect();
        };
        return;
      }

      const [{ gsap }, { ScrollTrigger }, { default: Lenis }] = await Promise.all([import("gsap"), import("gsap/ScrollTrigger"), import("lenis")]);
      if (cancelled) return;
      gsap.registerPlugin(ScrollTrigger);
      const lenis = new Lenis({ lerp: 0.1 });
      lenis.on("scroll", ScrollTrigger.update);
      const tick = (t: number) => lenis.raf(t * 1000);
      gsap.ticker.add(tick);
      gsap.ticker.lagSmoothing(0);

      const st = ScrollTrigger.create({
        trigger: pin.current,
        start: "top top",
        end: small ? "+=170%" : "+=230%",
        pin: true,
        scrub: true,
        onUpdate: (self) => apply(self.progress),
      });
      apply(0);
      scene?.setActive(!document.hidden);

      // section reveals: once, near the viewport
      const reveals = gsap.utils.toArray<HTMLElement>("[data-reveal]");
      const triggers = reveals.map((el) =>
        ScrollTrigger.create({ trigger: el, start: "top 85%", once: true, onEnter: () => el.classList.add(String(styles.in)) }),
      );

      cleanup = () => {
        triggers.forEach((t) => t.kill());
        st.kill();
        gsap.ticker.remove(tick);
        lenis.destroy();
        window.removeEventListener("resize", onResize);
        document.removeEventListener("visibilitychange", onVis);
        io.disconnect();
      };
    })();

    return () => {
      cancelled = true;
      cleanup?.();
      scene?.dispose();
    };
  }, []);

  return (
    <div ref={root} className={styles.root} data-hud="dark">
      {/* the camera HUD: what the high-speed camera prints on every frame */}
      <header className={styles.hud}>
        <Link href="/" className={styles.hudBrand} aria-label="Airbag home">
          <LogoMark size={22} />
          <span className="font-display stretch-wide">AIRBAG</span>
        </Link>
        <span className={`${styles.hudTest} label`} aria-hidden>
          Test 0001 · BTC/USD · devnet
        </span>
        <span className={`${styles.hudClock} label num`} aria-hidden ref={clock}>
          T −00:00.412 s
        </span>
        <Link href="/board/" className={styles.hudCta}>
          Open the app
        </Link>
      </header>

      <main id="main">
        <section ref={pin} className={styles.pin} aria-labelledby="airbag-title">
          <div ref={stage} className={styles.stage}>
            <span className={`${styles.corner} ${styles.tl}`} aria-hidden />
            <span className={`${styles.corner} ${styles.tr}`} aria-hidden />
            <span className={`${styles.corner} ${styles.bl}`} aria-hidden />
            <span className={`${styles.corner} ${styles.br}`} aria-hidden />

            <canvas ref={canvas} className={styles.canvas} aria-hidden data-failed={glFailed ? "1" : undefined} />

            <svg className={styles.chart} viewBox="0 0 1000 300" preserveAspectRatio="none" aria-hidden>
              <path ref={path} d={PATH} className={styles.price} vectorEffect="non-scaling-stroke" />
              <line x1="0" y1="220" x2="1000" y2="220" className={styles.barrier} vectorEffect="non-scaling-stroke" />
              <g ref={dot} className={styles.touch} data-on="0">
                <circle cx="760" cy="220" r="7" />
              </g>
            </svg>
            <span className={`${styles.barrierLabel} label num`} aria-hidden>
              Barrier · BTC $47,250
            </span>

            <h1 ref={word} id="airbag-title" className={`${styles.word} font-display`}>
              <span className="sr-only">Airbag: touch claims on Solana</span>
              <span aria-hidden>AIRBAG</span>
            </h1>

            <div ref={copy} className={styles.heroCopy}>
              <p className={styles.lede}>Call a level. When the price touches it, your claim pays out seconds later.</p>
              <div className={styles.ctas}>
                <Link href="/board/" className={styles.primary}>
                  Open the Hit Board
                </Link>
                <Link href="/how-it-works/" className={styles.secondary}>
                  How it works
                </Link>
              </div>
              <span className={`${styles.cue} label`} aria-hidden>
                Scroll to run the test ↓
              </span>
            </div>

            <div ref={fill} className={styles.fill} aria-hidden />
          </div>
        </section>

        <div className={styles.paper}>
          <section className={styles.phase} aria-labelledby="p1">
            <div className={`${styles.phaseHead} ${styles.reveal}`} data-reveal>
              <span className="label">01 · call</span>
              <h2 id="p1" className={styles.h2}>
                <span>Call a level.</span>
              </h2>
              <p className={styles.body}>
                Pick a price and a window: “BTC touches $51,000 by 1 January”. The board shows what the market charges and how often levels like it were touched in two years of data.
              </p>
            </div>
            <LiveLadder />
            <Link href="/board/" className={styles.primary}>
              Open the Hit Board
            </Link>
          </section>

          <section className={styles.phase} aria-labelledby="p2">
            <div className={`${styles.phaseHead} ${styles.reveal}`} data-reveal>
              <span className="label">02 · touch</span>
              <h2 id="p2" className={styles.h2}>
                <span>The price touches it.</span>
              </h2>
              <p className={styles.body}>
                Any Full-verified Pyth print at or through your level counts, at any moment in the window. Not the close: the touch.
              </p>
            </div>
            <ol className={styles.film} aria-label="The print that touched BTC $47,250 on 7 December 2026">
              {[
                ["T −15 s", "> 47,250", "above the line"],
                ["T −10 s", "> 47,250", "above the line"],
                ["T −5 s", "> 47,250", "above the line"],
                ["12:27:19 UTC", "47,249.12", "touch · conf 3.8 bps"],
              ].map(([t, px, k], i) => (
                <li key={t} className={styles.frame} data-touch={i === 3 ? "1" : undefined}>
                  <span className="label">{t}</span>
                  <span className="num">{px}</span>
                  <span className="label">{k}</span>
                </li>
              ))}
            </ol>
          </section>

          <section className={styles.phase} aria-labelledby="p3">
            <div className={`${styles.phaseHead} ${styles.reveal}`} data-reveal>
              <span className="label">03 · proof</span>
              <h2 id="p3" className={styles.h2}>
                <span>Anyone posts the proof.</span>
              </h2>
              <p className={styles.body}>
                The program checks 3 of 5 Pyth Pro router signatures and the print’s Merkle path itself. There is no resolver key, and no instruction takes an outcome. Whoever holds the print can submit it; the money still only goes to the claim’s owner.
              </p>
            </div>
            <dl className={styles.facts}>
              <div>
                <dt className="label">Signers</dt>
                <dd className="num">3 / 5</dd>
              </div>
              <div>
                <dt className="label">Resolver keys</dt>
                <dd className="num">0</dd>
              </div>
              <div>
                <dt className="label">Checks you can re-run</dt>
                <dd className="num">13</dd>
              </div>
            </dl>
            <Link href="/verify/" className={styles.secondaryDark}>
              Re-check a payout yourself
            </Link>
          </section>

          <section className={styles.phase} aria-labelledby="p4">
            <div className={`${styles.phaseHead} ${styles.reveal}`} data-reveal>
              <span className="label">04 · paid</span>
              <h2 id="p4" className={styles.h2}>
                <span>Paid to the owner.</span>
              </h2>
              <p className={styles.body}>The payout lands in the same transaction as the proof, seconds after the print. These are the real ones so far.</p>
            </div>
            <PayoutRows />
            <Link href="/saved/" className={styles.secondaryDark}>
              See every payout
            </Link>
          </section>

          <section className={`${styles.phase} ${styles.split}`} aria-labelledby="backs">
            <div className={`${styles.phaseHead} ${styles.reveal}`} data-reveal>
              <span className="label">What backs it</span>
              <h2 id="backs" className={styles.h2}>
                <span>Two digitals and a full reserve.</span>
              </h2>
              <p className={styles.body}>
                Each $1 of cover holds two PREDICT pm-AMM digitals that pay if the price ends beyond the level, and the vault locks the payout from a reserve that always covers every open claim. You can lose the premium; nothing more.
              </p>
            </div>
            <div className={styles.diagram}>
              <ReflectionDiagram compact />
            </div>
          </section>

          <section className={styles.phase} aria-labelledby="gameday">
            <div className={`${styles.phaseHead} ${styles.reveal}`} data-reveal>
              <span className="label">Game day</span>
              <h2 id="gameday" className={styles.h2}>
                <span>Windows that close after the print.</span>
              </h2>
              <p className={styles.body}>This week’s BTC and SOL windows end two hours after the FOMC statement and the CPI release. Sales pause five minutes either side of each.</p>
            </div>
            <GameDay />
          </section>

          <footer className={styles.footer}>
            <p className={styles.status}>Devnet only. Test money (dUSDC). Unaudited. No real users yet.</p>
            <nav aria-label="More" className={styles.links}>
              <a href="https://github.com/<owner>/airbag">Source code</a>
              <a href="https://github.com/<owner>/airbag/blob/main/JUDGES.md">Judges’ guide</a>
              <Link href="/api-docs/">Odds API</Link>
              <Link href="/how-it-works/">How it works</Link>
              <Link href="/risk/">Risks</Link>
              <Link href="/brand/">Brand</Link>
            </nav>
          </footer>
        </div>
      </main>
    </div>
  );
}
