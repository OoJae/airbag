/**
 * The reflection principle in one picture. After the path first touches B, the mirror image of the
 * rest of the path (reflected about B) is just as likely as the path itself. So when a
 * touch happens, "close below B" is a coin flip: each close-below digital is worth about ½, and two of them
 * are worth about the $1 the touch claim pays.
 */
const B = 170;
const PRE = [80, 92, 86, 104, 97, 118, 111, 133, 126, 148, 141, 160, 156, 170];
const POST = [0, -8, -3, -15, -9, -22, -17, -30, -24, -38, -31, -44, -40, -52, -47, -50];
const X0 = 40;
const STEP = 20;
const TOUCH_X = X0 + STEP * (PRE.length - 1);

function pts(ys: number[], x0: number): string {
  return ys.map((y, i) => `${x0 + i * STEP},${y}`).join(" ");
}

export function ReflectionDiagram({ compact = false }: { compact?: boolean }) {
  const actual = POST.map((d) => B + d);
  const mirror = POST.map((d) => B - d);
  const endX = TOUCH_X + STEP * (POST.length - 1);
  return (
    <figure className="w-full">
      <svg
        viewBox="0 0 640 290"
        role="img"
        aria-labelledby="refl-title refl-desc"
        className="h-auto w-full"
      >
        <title id="refl-title">Reflection principle</title>
        <desc id="refl-desc">
          A price path starts above the barrier and touches it. From the touch on, the real path and its mirror image about
          the barrier are equally likely; one ends above the barrier, the other below. So at the touch, a digital that pays
          if the price closes below the barrier is worth about one half, and two of them are worth about one touch claim.
        </desc>
        {/* below-barrier zone at expiry */}
        <rect x={endX - 6} y={B} width={22} height={100} fill="var(--down-soft)" />
        <line x1={X0} y1={20} x2={X0} y2={270} stroke="var(--axis)" strokeWidth="1" />
        <line x1={endX + 2} y1={20} x2={endX + 2} y2={270} stroke="var(--axis)" strokeWidth="1" />
        {/* barrier */}
        <line x1={X0} y1={B} x2={endX + 16} y2={B} stroke="var(--accent)" strokeWidth="2.5" strokeDasharray="10 6" />
        <text x={X0 + 6} y={B - 8} fontSize="13" fontWeight="650" fill="var(--accent-ink)">
          Barrier B
        </text>
        {/* path before the touch */}
        <polyline points={pts(PRE, X0)} fill="none" stroke="var(--ink)" strokeWidth="2.4" strokeLinejoin="round" strokeLinecap="round" />
        {/* mirror path after the touch */}
        <polyline
          points={pts(mirror, TOUCH_X)}
          fill="none"
          stroke="var(--down-fill)"
          strokeWidth="2.2"
          strokeDasharray="5 5"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        {/* actual path after the touch */}
        <polyline points={pts(actual, TOUCH_X)} fill="none" stroke="var(--ink)" strokeWidth="2.4" strokeLinejoin="round" strokeLinecap="round" />
        {/* start */}
        <circle cx={X0} cy={PRE[0]} r="5" fill="var(--ink)" stroke="var(--surface)" strokeWidth="2" />
        <text x={X0 + 10} y={PRE[0]! - 10} fontSize="13" fill="var(--ink-2)">
          price now
        </text>
        {/* touch */}
        <circle cx={TOUCH_X} cy={B} r="7" fill="var(--accent)" className="touch-pulse" opacity="0.6" />
        <circle cx={TOUCH_X} cy={B} r="6" fill="var(--accent)" stroke="var(--surface)" strokeWidth="2" />
        <text x={TOUCH_X - 8} y={B + 28} fontSize="13" fontWeight="650" fill="var(--ink)" textAnchor="end">
          touch: the claim pays
        </text>
        {/* end labels */}
        <circle cx={endX} cy={actual[actual.length - 1]} r="4.5" fill="var(--ink)" stroke="var(--surface)" strokeWidth="2" />
        <circle cx={endX} cy={mirror[mirror.length - 1]} r="4.5" fill="var(--down-fill)" stroke="var(--surface)" strokeWidth="2" />
        {!compact ? (
          <>
            <text x={endX - 10} y={actual[actual.length - 1]! - 12} fontSize="12.5" fill="var(--ink-2)" textAnchor="end">
              path closes above B
            </text>
            <text x={endX - 10} y={mirror[mirror.length - 1]! + 22} fontSize="12.5" fill="var(--ink-2)" textAnchor="end">
              its mirror closes below B (equally likely)
            </text>
          </>
        ) : null}
        <text x={X0} y={286} fontSize="12" fill="var(--muted)">
          now
        </text>
        <text x={endX + 2} y={286} fontSize="12" fill="var(--muted)" textAnchor="middle">
          T
        </text>
      </svg>
      <figcaption
        className={compact ? "mt-3 flex flex-col gap-2" : "mt-3 grid gap-3 sm:grid-cols-[auto_1fr] sm:items-center"}
      >
        <div className="flex items-center gap-2 text-sm font-semibold" aria-label="One touch claim is about two close-below digitals">
          <span className="rounded-lg border border-accent/60 bg-accent-soft px-2.5 py-1.5">1 touch claim</span>
          <span className="text-muted">≈</span>
          <span className="rounded-lg border border-line-strong bg-surface-2 px-2.5 py-1.5">2 × “close below B” digital</span>
        </div>
        <p className="text-sm text-ink-2">
          When a touch happens, closing below B is a coin flip, so each digital is worth about ½ and two are worth the
          $1 the claim pays. Exact form: P(touch) = 2·D<sub>B</sub> − Put(B)/B.
        </p>
      </figcaption>
    </figure>
  );
}
