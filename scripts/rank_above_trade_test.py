"""Read-only: among stocks above the Trade line, which standard indicators picked the better ones?"""
import numpy as np
import pandas as pd

from etl.db import session_scope

SQL = """
SELECT f.as_of_date d, f.tos_symbol s, f.fwd_5d_pct f5, f.fwd_20d_pct f20,
       t.last_price px, t.a_trade_value trade, t.a_trend_value trend, t.rsi, t.iv_percentile ivp, t.hv_percentile hvp,
       v.hv, t.sma_20 avg_20, t.sma_50, t.sma_200, t.volume, t.a_macdh_d_brr macdh,
       r.lrr, r.trr, a.final_code code
  FROM drv_factor_snapshot f
  JOIN drv_technicals t ON t.as_of_date = f.as_of_date AND t.tos_symbol = f.tos_symbol
  LEFT JOIN drv_vol_spike v ON v.as_of_date = f.as_of_date AND v.tos_symbol = f.tos_symbol
  LEFT JOIN drv_rr r ON r.as_of_date = f.as_of_date AND r.tos_symbol = f.tos_symbol
  LEFT JOIN drv_actionable a ON a.as_of_date = f.as_of_date AND a.tos_symbol = f.tos_symbol
"""
with session_scope() as s:
    df = pd.read_sql(SQL, s.connection())
df = df.drop_duplicates(["d", "s"])
nums = "f5 f20 px trade trend rsi ivp hvp hv avg_20 sma_50 sma_200 volume macdh lrr trr".split()
for c in nums:
    df[c] = pd.to_numeric(df[c], errors="coerce")
df = df[(df.px > 3) & ~df.s.str.startswith(("/", "$")) & (df.f20.isna() | (df.f20.abs() < 60)) & (df.f5.isna() | (df.f5.abs() < 40))]
df = df.sort_values(["s", "d"])
# 3-month high and relative volume are worked out here from the daily history
df["hi3"] = df.groupby("s").px.transform(lambda x: x.rolling(63, min_periods=20).max())
df["rvol"] = df.volume / df.groupby("s").volume.transform(lambda x: x.rolling(63, min_periods=20).mean())
df["mom20"] = df.groupby("s").px.pct_change(20)
df["mom60"] = df.groupby("s").px.pct_change(60)
up = df[df.px > df.trade].copy()          # the gate the user asked for
for h in ("f5", "f20"):
    up["x" + h] = up[h] - up.groupby("d")[h].transform("mean")   # against the other above-Trade stocks
q = lambda c: up.groupby("d")[c].rank(pct=True)
off_high = up.px / up.hi3 - 1
up["off"] = off_high
pos = (up.px - up.lrr) / (up.trr - up.lrr).where(up.trr > up.lrr)

FACTS = {
    "low volatility (HV, bottom third)": q("hv") <= 1 / 3,
    "high volatility (HV, top third)": q("hv") >= 2 / 3,
    "low IV percentile (<=30)": up.ivp <= 30,
    "low HV percentile (<=30)": up.hvp <= 30,
    "RSI <= 45": up.rsi <= 45,
    "RSI <= 55": up.rsi <= 55,
    "RSI >= 65": up.rsi >= 65,
    "beaten down: 15%+ off 3-month high": off_high <= -.15,
    "near 3-month high (within 3%)": off_high >= -.03,
    "weak 20 days (bottom third)": q("mom20") <= 1 / 3,
    "weak 60 days (bottom third)": q("mom60") <= 1 / 3,
    "strong 60 days (top third)": q("mom60") >= 2 / 3,
    "below 200-day average": up.px < up.sma_200,
    "above 50-day average": up.px > up.sma_50,
    "below 20-day average": up.px < up.avg_20,
    "above Trend too": up.px > up.trend,
    "low in risk range (<=35%)": pos <= .35,
    "MACD histogram rising": up.macdh > 0,
    "heavy volume (rvol >= 1.2)": up.rvol >= 1.2,
    "light volume (rvol <= 0.7)": up.rvol <= .7,
}
dates = sorted(up.d.unique())
half = dates[len(dates) // 2]
print("above-Trade rows", len(up), "per day", len(up) // len(dates), "days", len(dates), "split", half)
print("filled:", {c: f"{up[c].notna().mean():.0%}" for c in "hv hvp ivp rsi hi3 sma_200 macdh rvol".split()})
for name, base in (("ALL above Trade", up.s.notna()), ("above Trade with a BUY call", up.code.isin(["BM", "BMN", "BS"]))):
    print(f"\n== {name}: with the fact MINUS without (positive = the fact was better)")
    print(f"{'fact':38s} {'x5 H1':>6s} {'x5 H2':>6s} {'x20 H1':>6s} {'x20 H2':>6s}")
    for k, m in FACTS.items():
        cells = []
        for h in ("xf5", "xf20"):
            a = up[base & m.fillna(False)].groupby("d")[h].mean()
            b = up[base & ~m.fillna(False)].groupby("d")[h].mean()
            diff = (a - b).dropna()
            for part in (diff[diff.index < half], diff[diff.index >= half]):
                cells.append(f"{part.mean():6.2f}" if len(part) > 15 else "     -")
        print(f"{k:38s} " + " ".join(cells))

# The user's idea as stated: above Trade, then low volatility + low RSI + beaten down (one point each).
F = lambda m: m.fillna(False).astype(int)
score = F(q("hv") <= 1 / 3) + F(up.rsi <= 55) + F(off_high <= -.10)
g = up.assign(sc=score)
g["rk"] = g.groupby("d").sc.rank(pct=True)
print("\n== AS ASKED: low volatility + RSI<=55 + 10% off high, among above-Trade stocks")
for label, part in (("first half", g[g.d < half]), ("second half", g[g.d >= half])):
    for h in ("f5", "f20"):
        a = part[part.sc >= 2].groupby("d")[h].mean()
        b = part[part.sc == 0].groupby("d")[h].mean()
        diff = (a - b).dropna()
        print(f"{label:12s} {h}: 2+ points {a.mean():6.2f}%  0 points {b.mean():6.2f}%  | better on {100*(diff>0).mean():.0f}% of {len(diff)} days")

# Proposed: beaten down (15%+ off the 3-month high), RSI<=45, below the 200-day average (one point each).
g = up.assign(sc=F(off_high <= -.15) + F(up.rsi <= 45) + F(up.px < up.sma_200))
print("\n== PROPOSED score, among above-Trade stocks (return against the other above-Trade stocks)")
for base_name, base in (("all above Trade", g.s.notna()), ("BUY calls", g.code.isin(["BM", "BMN", "BS"]))):
    for label, part in (("first half", g[base & (g.d < half)]), ("second half", g[base & (g.d >= half)])):
        for h in ("xf5", "xf20"):
            a = part[part.sc >= 2].groupby("d")[h].mean()
            b = part[part.sc == 0].groupby("d")[h].mean()
            diff = (a - b).dropna()
            print(f"{base_name:16s} {label:12s} {h:5s} 2+ {a.mean():6.2f}  0 {b.mean():6.2f} | better on {100*(diff>0).mean():.0f}% of {len(diff)} days")
last = g[g.d == g.d.max()]
print("\nlatest day", g.d.max(), "above Trade", len(last), "points:", last.sc.value_counts().sort_index().to_dict())
top = last[last.sc == 3].sort_values("off")
print("3 points:", len(top), "| with a buy call:", top[top.code.isin(["BM", "BMN", "BS"])].s.tolist()[:15])
print("2+ points with a buy call:", last[(last.sc >= 2) & last.code.isin(["BM", "BMN", "BS"])].sort_values(["sc", "off"], ascending=[False, True]).s.tolist()[:20])
