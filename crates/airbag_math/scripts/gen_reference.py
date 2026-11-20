#!/usr/bin/env python3
"""High-precision (80-digit `decimal`) reference values for tests/accuracy.rs.

Inputs are exact I80F48 values (integer bit patterns / 2^48), chosen deterministically
(fixed seed). For each function the fixture stores `ref_scaled` = reference × 2^48 as a
decimal string, so the Rust test measures the error of each result in ulps exactly.

  * exp, ln, sqrt: `decimal` built-ins.
  * phi(z) = exp(-z^2/2) / sqrt(2*pi).
  * Phi(z) = 1/2 + phi(z) * sum_n z^(2n+1) / (2n+1)!!  (all terms positive for z > 0;
    Phi(-z) = 1 - Phi(z)); pi by Machin's formula.
  * Phi^-1(p): Newton on the 80-digit Phi from a float start (statistics.NormalDist).
  * D*(S, B, sigma, tau) and the down/up touch prices from the 80-digit Phi.

Usage (from the crate root):
    python3 -I scripts/gen_reference.py > tests/data/hp_reference.json
"""
import json
import random
import statistics
import sys
from decimal import Decimal, getcontext

getcontext().prec = 80
TWO48 = Decimal(2) ** 48
YEAR = Decimal(31_536_000)


def arctan_inv(n):
    x = Decimal(1) / n
    x2 = x * x
    term = x
    s = x
    k = 1
    eps = Decimal(10) ** -78
    while True:
        term *= -x2
        k += 2
        t = term / k
        if abs(t) < eps:
            return s
        s += t


PI = 16 * arctan_inv(5) - 4 * arctan_inv(239)
INV_SQRT_2PI = 1 / (2 * PI).sqrt()


def phi(z):
    return (-(z * z) / 2).exp() * INV_SQRT_2PI


def Phi(z):
    if z == 0:
        return Decimal("0.5")
    a = abs(z)
    z2 = a * a
    term = a
    s = a
    n = 0
    eps = Decimal(10) ** -75
    while True:
        n += 1
        term = term * z2 / (2 * n + 1)
        s += term
        if term < eps * s:
            break
    upper = Decimal("0.5") + phi(a) * s  # Phi(|z|)
    return upper if z > 0 else 1 - upper


def Phi_inv(p):
    pf = float(p)
    x = Decimal(repr(statistics.NormalDist().inv_cdf(pf)))
    for _ in range(6):
        x = x - (Phi(x) - p) / phi(x)
    return x


def fx(bits):
    return Decimal(bits) / TWO48


def scaled(v):
    return format(v * TWO48, ".30f")


def rnd_bits(r, lo, hi):
    return r.randint(int(lo * 2**48), int(hi * 2**48))


def main():
    r = random.Random(20261120)
    out = {"note": __doc__.strip().splitlines()[0], "exp": [], "ln": [], "sqrt": [], "pdf": [],
           "cdf": [], "inv_cdf": [], "digital_below": [], "touch_down": [], "touch_up": []}

    xs = [rnd_bits(r, -34, 54.7) for _ in range(300)] + [rnd_bits(r, -1, 1) for _ in range(100)]
    xs += [0, 1, -1, 2**48, -(2**48), int(54.7 * 2**48), int(-33.9 * 2**48)]
    for b in xs:
        out["exp"].append({"x": str(b), "ref_scaled": scaled(fx(b).exp())})

    ls = []
    for _ in range(400):
        mag = r.randint(1, 126)
        ls.append(r.randint(1 << (mag - 1), (1 << mag) - 1))
    ls += [1, 2, 3, 2**48, 2**49, 2**47, 2**126 - 1]
    for b in ls:
        out["ln"].append({"x": str(b), "ref_scaled": scaled(fx(b).ln())})
        out["sqrt"].append({"x": str(b), "ref_scaled": scaled(fx(b).sqrt())})

    zs = [rnd_bits(r, -9, 9) for _ in range(400)] + [rnd_bits(r, -0.5, 0.5) for _ in range(50)]
    zs += [0, 1, -1, int(7.07106781186547 * 2**48), int(-7.07106781186547 * 2**48), int(-7.071 * 2**48)]
    for b in zs:
        z = fx(b)
        out["pdf"].append({"z": str(b), "ref_scaled": scaled(phi(z))})
        out["cdf"].append({"z": str(b), "ref_scaled": scaled(Phi(z))})

    ps = []
    for _ in range(150):
        ps.append(r.randint(1, 2**48 - 1))
    for _ in range(150):
        e = r.randint(1, 47)
        ps.append(r.randint(1, 2**e))
    for _ in range(50):
        e = r.randint(1, 47)
        ps.append(2**48 - r.randint(1, 2**e))
    ps += [1, 2, 2**48 - 1, 2**47, int(0.075 * 2**48), int(0.925 * 2**48), 4870]
    for b in ps:
        if 0 < b < 2**48:
            out["inv_cdf"].append({"p": str(b), "ref_scaled": scaled(Phi_inv(fx(b)))})

    # pricing: S, barrier as exact I80F48 prices, sigma as I80F48, tau in seconds
    cases = []
    for _ in range(250):
        s = Decimal(r.choice([66, 140, 152.37, 98000, 3.2]))
        dist = Decimal(repr(r.uniform(0.001, 0.4)))
        sigma = Decimal(repr(r.uniform(0.1, 2.5)))
        tau = r.choice([600, 3600, 86400, 187200, 604800, 2592000, r.randint(300, 31_536_000)])
        cases.append((s, dist, sigma, tau))
    cases += [(Decimal(100), Decimal("0.08"), Decimal("0.7"), 86400), (Decimal(100), Decimal("0.15"), Decimal("0.7"), 604800),
              (Decimal(100), Decimal("0.006"), Decimal("0.7"), 3600)]
    for s, dist, sigma, tau in cases:
        sb = int((s * TWO48).to_integral_value())
        bb = int((s * (1 - dist) * TWO48).to_integral_value())
        hb = int((s * (1 + dist) * TWO48).to_integral_value())
        gb = int((sigma * TWO48).to_integral_value())
        S, B, H, sig = fx(sb), fx(bb), fx(hb), fx(gb)
        v = sig * (Decimal(tau) / YEAR).sqrt()
        # down: D* = Phi(ln(B/S)/v + v/2); touch = Phi(-d2) + (S/B) Phi(-d1)
        d1 = ((S / B).ln() + v * v / 2) / v
        d2 = d1 - v
        dstar = Phi(-d2)
        tdown = Phi(-d2) + (S / B) * Phi(-d1)
        u1 = ((S / H).ln() + v * v / 2) / v
        u2 = u1 - v
        tup = Phi(u2) + (S / H) * Phi(u1)
        common = {"s": str(sb), "sigma": str(gb), "tau": tau}
        out["digital_below"].append(dict(common, b=str(bb), ref_scaled=scaled(dstar)))
        out["touch_down"].append(dict(common, b=str(bb), ref_scaled=scaled(tdown)))
        out["touch_up"].append(dict(common, h=str(hb), ref_scaled=scaled(tup)))

    json.dump(out, sys.stdout, indent=0)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
