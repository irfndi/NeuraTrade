import Base

# LAWS.bend — cross-cutting laws for the Bend search kernel (P4).
# Convention (per `bend guide`): this file STATES open claims and domain defs;
# PROOF.bend proves each law with a same-name def. `bend PROOF.bend` is the gate.
#
# - fee honesty: net score is exactly gross minus fee (no hidden skimming)
# - promotion guards: a guard-failing candidate never replaces the incumbent
# - search isolation (structural, see note): scoring is pure — no IO, no order
#   placement effects exist anywhere in the trial path; only `main` performs IO.

type Trial is Data:
  Trial{gross: U32, fee: U32, guards_ok: Bool}

def net(t: Trial) -> U32:
  match t:
    case Trial{g, f, _}:
      U32.sub(g, f)

def gross(t: Trial) -> U32:
  match t:
    case Trial{g, _, _}:
      g

def fee(t: Trial) -> U32:
  match t:
    case Trial{_, f, _}:
      f

def pick(a: Trial, b: Trial) -> Trial:
  match a:
    case Trial{_, _, False{}}:
      b
    case Trial{_, _, True{}}:
      match b:
        case Trial{_, _, False{}}:
          a
        case Trial{_, _, True{}}:
          a

law fee_honesty:
  for t: Trial
  { net(t) == U32.sub(gross(t), fee(t)) : U32 }

law pick_left_failing:
  for g1: U32
  for f1: U32
  for b: Trial
  { pick(Trial{g1, f1, False{}}, b) == b : Trial }

law pick_left_passing_right_failing:
  for g1: U32
  for f1: U32
  for g2: U32
  for f2: U32
  { pick(Trial{g1, f1, True{}}, Trial{g2, f2, False{}}) == Trial{g1, f1, True{}} : Trial }

def fee_honesty(t):
  match t:
    case Trial{g, f, _}:
      {==}

def pick_left_failing(g1, f1, b):
  {==}

def pick_left_passing_right_failing(g1, f1, g2, f2):
  {==}

# ---------------------------------------------------------------------------
# Chop-gate seed decision (2026-10-21).
#
# Mirrors the ladder's pre-seed gate on both sides of the port:
#   TS  `createLadderBarContext`/`seedLadderSide` (ladder-engine.ts)
#   Rust `advance_bar`/`seed_side` (crates/nt-ladder/src/lib.rs)
# The reason this is a law and not a comment: the Rust replay silently ran
# with the gate hardcoded off, which made every published "candidate" replay
# test a config nobody registered. These laws pin the decision table so a
# regression (gate dropped, tier order flipped) fails the gate instead of
# quietly changing a measured number.
#
# What is NOT modelled: Rung levels, sizing, fees, pauses. The laws are about
# the seed DECISION only — the axis the port diverged on.

type SeedAction is Data:
  Filled{}
  Kept{}
  Blocked{}
  Seeded{}

# TS `createLadderBarContext`: chopGateActive = threshold > 0 && adx14 >= threshold.
# 0 disarms the gate entirely — that is the live soak's value. Written with
# Bool combinators, not a match: Bend refuses to scrutinize a computed value
# ("give it its own def"), and `U32.is_gt(t, 0)` IS `t > 0`.
def chop_gate(+threshold: U32, adx: U32) -> Bool:
  Bool.and(U32.is_gt(threshold, {0 : U32}), U32.is_ge(adx, threshold))

# TS `seedLadderSide`: onlyWithTrend means long needs close > trend and short
# needs close < trend; the caller passes that comparison as `close_above`.
# No trend series => TS `trendAllows` is false, i.e. this def gets False{}.
def trend_allows(only_with_trend: Bool, close_above: Bool) -> Bool:
  match only_with_trend:
    case True{}:
      close_above
    case False{}:
      True{}

def seed_allowed(
  drawdown: Bool, chop: Bool, only_with_trend: Bool, close_above: Bool
) -> Bool:
  Bool.and(
    Bool.not(drawdown),
    Bool.and(Bool.not(chop), trend_allows(only_with_trend, close_above)),
  )

# The gate's verdict as data: Bend cannot match on `seed_allowed(...)` inline
# (computed scrutinee), so the conversion happens in a def of its own — and it
# must be defined ABOVE its caller (defs bind in file order).
def seed_result(allowed: Bool) -> SeedAction:
  match allowed:
    case True{}:
      Seeded{}
    case False{}:
      Blocked{}

# Rust `seed_side` tier order: filled rungs win, then armed rungs are KEPT
# untouched (the a07b3dd0 invariant: a blocked bar must not wipe armed rungs),
# and only an EMPTY side consults the gates.
def seed_action(
  has_filled: Bool,
  has_armed: Bool,
  drawdown: Bool,
  chop: Bool,
  only_with_trend: Bool,
  close_above: Bool,
) -> SeedAction:
  match has_filled:
    case True{}:
      Filled{}
    case False{}:
      match has_armed:
        case True{}:
          Kept{}
        case False{}:
          seed_result(seed_allowed(drawdown, chop, only_with_trend, close_above))

law gate_off_is_inert:
  for adx: U32
  { chop_gate({0 : U32}, adx) == False{} : Bool }

law gate_boundary_is_inclusive:
  for adx: U32
  { chop_gate({20 : U32}, adx) == U32.is_ge(adx, {20 : U32}) : Bool }

law clean_bar_seeds:
  for close_above: Bool
  { seed_action(False{}, False{}, False{}, False{}, False{}, close_above) == Seeded{} : SeedAction }

law chop_blocks_empty_seed:
  for close_above: Bool
  { seed_action(False{}, False{}, False{}, True{}, False{}, close_above) == Blocked{} : SeedAction }

law drawdown_blocks_empty_seed:
  for close_above: Bool
  { seed_action(False{}, False{}, True{}, False{}, False{}, close_above) == Blocked{} : SeedAction }

law trend_requires_direction:
  for dd: Bool
  for ch: Bool
  { seed_action(False{}, False{}, dd, ch, True{}, False{}) == Blocked{} : SeedAction }

law trend_satisfied_seeds:
  { seed_action(False{}, False{}, False{}, False{}, True{}, True{}) == Seeded{} : SeedAction }

law armed_kept_under_chop:
  for dd: Bool
  for close_above: Bool
  { seed_action(False{}, True{}, dd, True{}, False{}, close_above) == Kept{} : SeedAction }

law filled_dominates_gates:
  for ch: Bool
  for owt: Bool
  { seed_action(True{}, False{}, True{}, ch, owt, False{}) == Filled{} : SeedAction }

# Proofs. Each input the goal does not need is matched so the checker can
# reduce, keeping `{==}` honest (both sides compute to the same constructor).
def gate_off_is_inert(adx):
  {==}

def gate_boundary_is_inclusive(adx):
  {==}

def clean_bar_seeds(close_above):
  {==}

def chop_blocks_empty_seed(close_above):
  {==}

def drawdown_blocks_empty_seed(close_above):
  {==}

# Both gate inputs sit under `Bool.and`, whose reduction is stuck on a free
# variable, so the proof has to split on them (the goal refines per case).
def trend_requires_direction(dd, ch):
  match dd:
    case True{}:
      match ch:
        case True{}:
          {==}
        case False{}:
          {==}
    case False{}:
      match ch:
        case True{}:
          {==}
        case False{}:
          {==}

def trend_satisfied_seeds():
  {==}

def armed_kept_under_chop(dd, close_above):
  {==}

def filled_dominates_gates(ch, owt):
  {==}

# ---------------------------------------------------------------------------
# I2 — pointwise pre-trade caps, contrapositive (formal pilot slice).
#
# Mirrors the INTEGER gate in crates/nt-risk/src/lib.rs (`approve_full`):
# `position_risk_violations` (position%, notional%, min-orderable%),
# `drawdown_violations` (drawdown%, daily-loss%), and
# `trade_count_violations` (trades/day). Caps are parameters, not baked-in
# defaults, so the laws hold for any cap values.
#
# NON-CLAIM: these laws prove statements about this integer (U32) mirror
# ONLY. They do NOT prove anything about the live TypeScript float guard in
# services/neuratrade-cli-ts/src/risk/guards.ts (`makeRiskGuard`), whose
# float division/rounding can differ at boundaries. The mirror also assumes
# non-negative money inputs (Rust `Money` is signed i64; `pct_of` clamps
# negative percentages to 0, which U32 cannot represent; the pct_risk
# VALUE saturates above U32.MAX, but the cap checks go through pct_le_cap,
# which carries the quotient overflow and rejects instead — see below).
#
# DEFAULT DIVERGENCE (flagged, NOT fixed here): TS live defaults are
# maxDrawdownPct=5 / maxDailyLossPct=2 (guards.ts `defaultRiskLimits(true)`)
# while Rust `RiskLimits::live()` ships 15 / 5. The caps below are quantified
# parameters, so no default is changed by these laws. A second basis
# divergence: Rust daily loss is (day_start-current)/day_start, TS is
# -dailyRealizedPnl/startOfDayCapital — the mirror follows Rust.
#
# NOT modelled (Rust `approve_full` also requires these for `Ok`, so
# approve => cap below is the sound direction; cap-violation => reject):
# capital floor, live-trading switch, symbol/product allowlists, leverage
# cap, and throughput notes (Rust returns throughput on the Ok path; TS
# folds it into hard violations — either way it is outside I2's six caps).

# Rust `pct_of(part, whole)`: part*100/whole truncated, 0 when whole<=0.
# Overflow (CR 6312601015): Bend `U32.mul` wraps at 32 bits, so the naive
# `U32.div(U32.mul(part, 100), whole)` diverges from Rust's i128 product
# (part=42949673, whole=100000000 wrapped to 0; Rust computes 42). Bend
# Base has no U64, so the product is built as a 64-bit (hi, lo) U32 pair
# from 16-bit limbs (each limb*100 fits U32) and divided by a 64-step
# shift-subtract loop (Nat fuel); the remainder doubling detects its own
# U32 overflow (rem >= 2^31) instead of wrapping silently.
# SATURATION vs CAP DECISIONS (CR 6324102388): the pct_risk VALUE is U32,
# so a true percentage above U32.MAX (4294967295) saturates at U32.MAX
# instead of matching Rust's i128 value. But the divider also returns the
# quotient's high word as an overflow flag (`over`, i.e. qhi != 0), and the
# cap checks below use pct_le_cap, NOT the saturated value: pct_le_cap
# rejects whenever `over` is set, for every U32 cap including U32.MAX,
# while an exact quotient equal to the cap (including == U32.MAX) passes.
# So the cap DECISIONS are exact for all inputs (whole > 0); only the
# reported pct_risk value saturates above U32.MAX.
type PctQ is Data:
  PctQ{q: U32, over: Bool}

def pct_div64_go(fuel: Nat, +whole: U32, +rem: U32, +dhi: U32, +dlo: U32, +qhi: U32, +qlo: U32) -> PctQ:
  match fuel:
    case 0n:
      PctQ{qlo, U32.is_ne(qhi, {0 : U32})}
    case 1n+p:
      bit_lo = U32.is_ge(dlo, {2147483648 : U32})
      bit_hi = U32.is_ge(dhi, {2147483648 : U32})
      bit_qlo = U32.is_ge(qlo, {2147483648 : U32})
      rem_ovf = U32.is_ge(rem, {2147483648 : U32})
      +rem_sh = U32.add(U32.shl(rem), Bool.to_u32(bit_hi))
      +ge = Bool.or(rem_ovf, U32.is_ge(rem_sh, whole))
      rem2 = Bool.pick(U32, ge, U32.sub(rem_sh, whole), rem_sh)
      dlo2 = U32.shl(dlo)
      dhi2 = U32.add(U32.shl(dhi), Bool.to_u32(bit_lo))
      qlo2 = U32.add(U32.shl(qlo), Bool.to_u32(ge))
      qhi2 = U32.add(U32.shl(qhi), Bool.to_u32(bit_qlo))
      pct_div64_go(p, whole, rem2, dhi2, dlo2, qhi2, qlo2)

def pct_risk_nz_q(+part: U32, whole: U32) -> PctQ:
  hi16 = U32.shrn(part, 16n)
  lo16 = U32.and(part, {65535 : U32})
  +hi100 = U32.mul(hi16, {100 : U32})
  +lo100 = U32.mul(lo16, {100 : U32})
  ahi = U32.shrn(hi100, 16n)
  alo = U32.and(hi100, {65535 : U32})
  +dlo = U32.add(U32.mul(alo, {65536 : U32}), lo100)
  carry = Bool.to_u32(U32.is_lt(dlo, lo100))
  dhi = U32.add(ahi, carry)
  pct_div64_go(64n, whole, {0 : U32}, dhi, dlo, {0 : U32}, {0 : U32})

# Saturating value extraction: overflow collapses to U32.MAX. (Own def:
# Bend refuses to match on a computed value inline.)
def pct_sat(pq: PctQ) -> U32:
  match pq:
    case PctQ{_, True{}}:
      {4294967295 : U32}
    case PctQ{q, False{}}:
      q

def pct_risk_nz(+part: U32, whole: U32) -> U32:
  pct_sat(pct_risk_nz_q(part, whole))

def pct_risk(+part: U32, +whole: U32) -> U32:
  Bool.pick(U32, U32.is_eq(whole, {0 : U32}), {0 : U32}, pct_risk_nz(part, whole))

# Cap check on the TRUE quotient: reject on overflow for every U32 cap;
# exact quotient == cap (including U32.MAX) passes. whole == 0: pct is 0.
def pct_q_le_cap(pq: PctQ, cap: U32) -> Bool:
  match pq:
    case PctQ{_, True{}}:
      False{}
    case PctQ{q, False{}}:
      Bool.not(U32.is_gt(q, cap))

def pct_nz_le_cap(+part: U32, whole: U32, cap: U32) -> Bool:
  pct_q_le_cap(pct_risk_nz_q(part, whole), cap)

def pct_le_cap(+part: U32, +whole: U32, cap: U32) -> Bool:
  Bool.or(U32.is_eq(whole, {0 : U32}), pct_nz_le_cap(part, whole, cap))

# Boundary laws pinning the overflow fix at the CR counterexample and at
# the saturation limit (concrete cases; symbolic laws cannot reduce).
law pct_risk_overflow_boundary:
  { pct_risk({42949673 : U32}, {100000000 : U32}) == {42 : U32} : U32 }

law pct_risk_exact_full:
  { pct_risk({100000000 : U32}, {100000000 : U32}) == {100 : U32} : U32 }

law pct_risk_saturates_above_u32:
  { pct_risk({4294967295 : U32}, {1 : U32}) == {4294967295 : U32} : U32 }

def pct_risk_overflow_boundary():
  {==}

def pct_risk_exact_full():
  {==}

def pct_risk_saturates_above_u32():
  {==}

# Rust `leverage.max(1)` in `position_risk_violations`.
def lev_floor(lev: U32) -> U32:
  U32.max(lev, {1 : U32})

# Rust `(from - to).max(0)` (drawdown/daily-loss shortfall), saturating.
def shortfall(+from_v: U32, +to_v: U32) -> U32:
  Bool.pick(U32, U32.is_ge(to_v, from_v), {0 : U32}, U32.sub(from_v, to_v))

def position_ok(pos_val: U32, lev: U32, capital: U32, max_pos_pct: U32) -> Bool:
  pct_le_cap(U32.div(pos_val, lev_floor(lev)), capital, max_pos_pct)

def notional_ok(notional_val: U32, capital: U32, max_notional_pct: U32) -> Bool:
  pct_le_cap(notional_val, capital, max_notional_pct)

def min_orderable_ok(min_orderable: U32, lev: U32, capital: U32, max_pos_pct: U32) -> Bool:
  pct_le_cap(U32.div(min_orderable, lev_floor(lev)), capital, max_pos_pct)

def drawdown_ok(current: U32, +peak: U32, max_dd_pct: U32) -> Bool:
  pct_le_cap(shortfall(peak, current), peak, max_dd_pct)

def daily_loss_ok(current: U32, +day_start: U32, max_dl_pct: U32) -> Bool:
  pct_le_cap(shortfall(day_start, current), day_start, max_dl_pct)

# Rust: violation iff trades_today >= max (note >=, unlike the > caps above).
def trades_ok(trades_today: U32, max_trades_day: U32) -> Bool:
  Bool.not(U32.is_ge(trades_today, max_trades_day))

def caps_approve(s_ok: Bool, n_ok: Bool, m_ok: Bool, dd_ok: Bool, dl_ok: Bool, t_ok: Bool) -> Bool:
  Bool.and(s_ok, Bool.and(n_ok, Bool.and(m_ok, Bool.and(dd_ok, Bool.and(dl_ok, t_ok)))))

def risk_ok(
  pos_val: U32, notional_val: U32, min_orderable: U32, +lev: U32, +capital: U32,
  +current: U32, peak: U32, day_start: U32, trades_today: U32,
  +max_pos_pct: U32, max_notional_pct: U32, max_dd_pct: U32, max_dl_pct: U32, max_trades_day: U32,
) -> Bool:
  caps_approve(
    position_ok(pos_val, lev, capital, max_pos_pct),
    notional_ok(notional_val, capital, max_notional_pct),
    min_orderable_ok(min_orderable, lev, capital, max_pos_pct),
    drawdown_ok(current, peak, max_dd_pct),
    daily_loss_ok(current, day_start, max_dl_pct),
    trades_ok(trades_today, max_trades_day),
  )

# Cap-decision laws at the overflow seam (CR 6324102388). pct_risk saturates
# above, but pct_le_cap / notional_ok / risk_ok must reject a true quotient
# > U32.MAX even when the cap is U32.MAX, and accept an exact == cap.
# CR counterexample: 42949673*100/1 = 4294967300 > U32.MAX, cap U32.MAX.
law pct_cap_rejects_cr_quotient_overflow:
  { notional_ok({42949673 : U32}, {1 : U32}, {4294967295 : U32}) == False{} : Bool }

# Exact U32.MAX+1: 1073741824*100/25 = 4294967296, cap U32.MAX.
law pct_cap_rejects_quotient_max_plus_one:
  { notional_ok({1073741824 : U32}, {25 : U32}, {4294967295 : U32}) == False{} : Bool }

# Exact quotient == U32.MAX cap: 4294967295*100/100 = 4294967295, passes.
law pct_cap_accepts_exact_u32_max:
  { notional_ok({4294967295 : U32}, {100 : U32}, {4294967295 : U32}) == True{} : Bool }

# Same counterexample through the full gate, other caps passing
# (pos/min 0, drawdown/daily-loss shortfall 0, trades 0 < 1).
law risk_ok_rejects_cr_quotient_overflow:
  { risk_ok({0 : U32}, {42949673 : U32}, {0 : U32}, {1 : U32}, {1 : U32}, {1 : U32}, {1 : U32}, {1 : U32}, {0 : U32}, {100 : U32}, {4294967295 : U32}, {100 : U32}, {100 : U32}, {1 : U32}) == False{} : Bool }

# Exact-max quotient through the full gate, other caps passing.
law risk_ok_accepts_exact_u32_max_quotient:
  { risk_ok({0 : U32}, {4294967295 : U32}, {0 : U32}, {1 : U32}, {100 : U32}, {1 : U32}, {1 : U32}, {1 : U32}, {0 : U32}, {100 : U32}, {4294967295 : U32}, {100 : U32}, {100 : U32}, {1 : U32}) == True{} : Bool }

def pct_cap_rejects_cr_quotient_overflow():
  {==}

def pct_cap_rejects_quotient_max_plus_one():
  {==}

def pct_cap_accepts_exact_u32_max():
  {==}

def risk_ok_rejects_cr_quotient_overflow():
  {==}

def risk_ok_accepts_exact_u32_max_quotient():
  {==}

# Abstract layer: approve => each component ok, as `ok OR NOT approve`
# (Bool.or matches its first arg, so splitting the target ok — and, for
# later components, the earlier oks in binder order — reduces every leaf).
law approve_requires_position_ok:
  for s_ok: Bool
  for n_ok: Bool
  for m_ok: Bool
  for dd_ok: Bool
  for dl_ok: Bool
  for t_ok: Bool
  { Bool.or(s_ok, Bool.not(caps_approve(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok))) == True{} : Bool }

law approve_requires_notional_ok:
  for s_ok: Bool
  for n_ok: Bool
  for m_ok: Bool
  for dd_ok: Bool
  for dl_ok: Bool
  for t_ok: Bool
  { Bool.or(n_ok, Bool.not(caps_approve(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok))) == True{} : Bool }

law approve_requires_min_orderable_ok:
  for s_ok: Bool
  for n_ok: Bool
  for m_ok: Bool
  for dd_ok: Bool
  for dl_ok: Bool
  for t_ok: Bool
  { Bool.or(m_ok, Bool.not(caps_approve(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok))) == True{} : Bool }

law approve_requires_drawdown_ok:
  for s_ok: Bool
  for n_ok: Bool
  for m_ok: Bool
  for dd_ok: Bool
  for dl_ok: Bool
  for t_ok: Bool
  { Bool.or(dd_ok, Bool.not(caps_approve(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok))) == True{} : Bool }

law approve_requires_daily_loss_ok:
  for s_ok: Bool
  for n_ok: Bool
  for m_ok: Bool
  for dd_ok: Bool
  for dl_ok: Bool
  for t_ok: Bool
  { Bool.or(dl_ok, Bool.not(caps_approve(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok))) == True{} : Bool }

law approve_requires_trades_ok:
  for s_ok: Bool
  for n_ok: Bool
  for m_ok: Bool
  for dd_ok: Bool
  for dl_ok: Bool
  for t_ok: Bool
  { Bool.or(t_ok, Bool.not(caps_approve(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok))) == True{} : Bool }

# Concrete layer: approve => each pct cap holds (phrased as pct_le_cap,
# which also rejects quotient overflow above U32.MAX; or
# `not(trades >= max)` for the daily cap), for all numeric inputs.
# Proofs apply the abstract laws to the concrete ok defs.
law approve_implies_position_le:
  for +pos_val: U32
  for +notional_val: U32
  for +min_orderable: U32
  for +lev: U32
  for +capital: U32
  for +current: U32
  for +peak: U32
  for +day_start: U32
  for +trades_today: U32
  for +max_pos_pct: U32
  for +max_notional_pct: U32
  for +max_dd_pct: U32
  for +max_dl_pct: U32
  for +max_trades_day: U32
  { Bool.or(pct_le_cap(U32.div(pos_val, lev_floor(lev)), capital, max_pos_pct), Bool.not(risk_ok(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day))) == True{} : Bool }

law approve_implies_notional_le:
  for +pos_val: U32
  for +notional_val: U32
  for +min_orderable: U32
  for +lev: U32
  for +capital: U32
  for +current: U32
  for +peak: U32
  for +day_start: U32
  for +trades_today: U32
  for +max_pos_pct: U32
  for +max_notional_pct: U32
  for +max_dd_pct: U32
  for +max_dl_pct: U32
  for +max_trades_day: U32
  { Bool.or(pct_le_cap(notional_val, capital, max_notional_pct), Bool.not(risk_ok(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day))) == True{} : Bool }

law approve_implies_min_orderable_le:
  for +pos_val: U32
  for +notional_val: U32
  for +min_orderable: U32
  for +lev: U32
  for +capital: U32
  for +current: U32
  for +peak: U32
  for +day_start: U32
  for +trades_today: U32
  for +max_pos_pct: U32
  for +max_notional_pct: U32
  for +max_dd_pct: U32
  for +max_dl_pct: U32
  for +max_trades_day: U32
  { Bool.or(pct_le_cap(U32.div(min_orderable, lev_floor(lev)), capital, max_pos_pct), Bool.not(risk_ok(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day))) == True{} : Bool }

law approve_implies_drawdown_le:
  for +pos_val: U32
  for +notional_val: U32
  for +min_orderable: U32
  for +lev: U32
  for +capital: U32
  for +current: U32
  for +peak: U32
  for +day_start: U32
  for +trades_today: U32
  for +max_pos_pct: U32
  for +max_notional_pct: U32
  for +max_dd_pct: U32
  for +max_dl_pct: U32
  for +max_trades_day: U32
  { Bool.or(pct_le_cap(shortfall(peak, current), peak, max_dd_pct), Bool.not(risk_ok(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day))) == True{} : Bool }

law approve_implies_daily_loss_le:
  for +pos_val: U32
  for +notional_val: U32
  for +min_orderable: U32
  for +lev: U32
  for +capital: U32
  for +current: U32
  for +peak: U32
  for +day_start: U32
  for +trades_today: U32
  for +max_pos_pct: U32
  for +max_notional_pct: U32
  for +max_dd_pct: U32
  for +max_dl_pct: U32
  for +max_trades_day: U32
  { Bool.or(pct_le_cap(shortfall(day_start, current), day_start, max_dl_pct), Bool.not(risk_ok(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day))) == True{} : Bool }

law approve_implies_trades_lt:
  for +pos_val: U32
  for +notional_val: U32
  for +min_orderable: U32
  for +lev: U32
  for +capital: U32
  for +current: U32
  for +peak: U32
  for +day_start: U32
  for +trades_today: U32
  for +max_pos_pct: U32
  for +max_notional_pct: U32
  for +max_dd_pct: U32
  for +max_dl_pct: U32
  for +max_trades_day: U32
  { Bool.or(Bool.not(U32.is_ge(trades_today, max_trades_day)), Bool.not(risk_ok(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day))) == True{} : Bool }

# Proofs of the abstract laws. Scrutinies follow binder order; once an
# earlier ok is False the approval is False regardless of the rest, and
# once the target ok is True the disjunction is True regardless.
def approve_requires_position_ok(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok):
  match s_ok:
    case True{}:
      {==}
    case False{}:
      {==}

def approve_requires_notional_ok(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok):
  match s_ok:
    case False{}:
      match n_ok:
        case True{}:
          {==}
        case False{}:
          {==}
    case True{}:
      match n_ok:
        case True{}:
          {==}
        case False{}:
          {==}

def approve_requires_min_orderable_ok(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok):
  match s_ok:
    case False{}:
      match m_ok:
        case True{}:
          {==}
        case False{}:
          {==}
    case True{}:
      match n_ok:
        case False{}:
          match m_ok:
            case True{}:
              {==}
            case False{}:
              {==}
        case True{}:
          match m_ok:
            case True{}:
              {==}
            case False{}:
              {==}

def approve_requires_drawdown_ok(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok):
  match s_ok:
    case False{}:
      match dd_ok:
        case True{}:
          {==}
        case False{}:
          {==}
    case True{}:
      match n_ok:
        case False{}:
          match dd_ok:
            case True{}:
              {==}
            case False{}:
              {==}
        case True{}:
          match m_ok:
            case False{}:
              match dd_ok:
                case True{}:
                  {==}
                case False{}:
                  {==}
            case True{}:
              match dd_ok:
                case True{}:
                  {==}
                case False{}:
                  {==}

def approve_requires_daily_loss_ok(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok):
  match s_ok:
    case False{}:
      match dl_ok:
        case True{}:
          {==}
        case False{}:
          {==}
    case True{}:
      match n_ok:
        case False{}:
          match dl_ok:
            case True{}:
              {==}
            case False{}:
              {==}
        case True{}:
          match m_ok:
            case False{}:
              match dl_ok:
                case True{}:
                  {==}
                case False{}:
                  {==}
            case True{}:
              match dd_ok:
                case False{}:
                  match dl_ok:
                    case True{}:
                      {==}
                    case False{}:
                      {==}
                case True{}:
                  match dl_ok:
                    case True{}:
                      {==}
                    case False{}:
                      {==}

def approve_requires_trades_ok(s_ok, n_ok, m_ok, dd_ok, dl_ok, t_ok):
  match s_ok:
    case False{}:
      match t_ok:
        case True{}:
          {==}
        case False{}:
          {==}
    case True{}:
      match n_ok:
        case False{}:
          match t_ok:
            case True{}:
              {==}
            case False{}:
              {==}
        case True{}:
          match m_ok:
            case False{}:
              match t_ok:
                case True{}:
                  {==}
                case False{}:
                  {==}
            case True{}:
              match dd_ok:
                case False{}:
                  match t_ok:
                    case True{}:
                      {==}
                    case False{}:
                      {==}
                case True{}:
                  match dl_ok:
                    case False{}:
                      match t_ok:
                        case True{}:
                          {==}
                        case False{}:
                          {==}
                    case True{}:
                      match t_ok:
                        case True{}:
                          {==}
                        case False{}:
                          {==}

# Concrete proofs: instantiate the abstract law with the six ok defs; the
# goal unfolds (risk_ok -> caps_approve -> position_ok ...) to that type.
def approve_implies_position_le(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day):
  approve_requires_position_ok(position_ok(pos_val, lev, capital, max_pos_pct), notional_ok(notional_val, capital, max_notional_pct), min_orderable_ok(min_orderable, lev, capital, max_pos_pct), drawdown_ok(current, peak, max_dd_pct), daily_loss_ok(current, day_start, max_dl_pct), trades_ok(trades_today, max_trades_day))

def approve_implies_notional_le(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day):
  approve_requires_notional_ok(position_ok(pos_val, lev, capital, max_pos_pct), notional_ok(notional_val, capital, max_notional_pct), min_orderable_ok(min_orderable, lev, capital, max_pos_pct), drawdown_ok(current, peak, max_dd_pct), daily_loss_ok(current, day_start, max_dl_pct), trades_ok(trades_today, max_trades_day))

def approve_implies_min_orderable_le(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day):
  approve_requires_min_orderable_ok(position_ok(pos_val, lev, capital, max_pos_pct), notional_ok(notional_val, capital, max_notional_pct), min_orderable_ok(min_orderable, lev, capital, max_pos_pct), drawdown_ok(current, peak, max_dd_pct), daily_loss_ok(current, day_start, max_dl_pct), trades_ok(trades_today, max_trades_day))

def approve_implies_drawdown_le(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day):
  approve_requires_drawdown_ok(position_ok(pos_val, lev, capital, max_pos_pct), notional_ok(notional_val, capital, max_notional_pct), min_orderable_ok(min_orderable, lev, capital, max_pos_pct), drawdown_ok(current, peak, max_dd_pct), daily_loss_ok(current, day_start, max_dl_pct), trades_ok(trades_today, max_trades_day))

def approve_implies_daily_loss_le(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day):
  approve_requires_daily_loss_ok(position_ok(pos_val, lev, capital, max_pos_pct), notional_ok(notional_val, capital, max_notional_pct), min_orderable_ok(min_orderable, lev, capital, max_pos_pct), drawdown_ok(current, peak, max_dd_pct), daily_loss_ok(current, day_start, max_dl_pct), trades_ok(trades_today, max_trades_day))

def approve_implies_trades_lt(pos_val, notional_val, min_orderable, lev, capital, current, peak, day_start, trades_today, max_pos_pct, max_notional_pct, max_dd_pct, max_dl_pct, max_trades_day):
  approve_requires_trades_ok(position_ok(pos_val, lev, capital, max_pos_pct), notional_ok(notional_val, capital, max_notional_pct), min_orderable_ok(min_orderable, lev, capital, max_pos_pct), drawdown_ok(current, peak, max_dd_pct), daily_loss_ok(current, day_start, max_dl_pct), trades_ok(trades_today, max_trades_day))

# ---------------------------------------------------------------------------
# I6 — stop-before-liquidation precondition (formal pilot slice).
#
# Mirrors the TS ladder liquidation model (`liquidationPrice`,
# ladder-grid.ts): l = max(1, leverage); if l <= 1 liquidation is disabled
# (price 0); else adverse move = max(1%, 1/l - maintenanceMarginRate).
# Integer-bp mirror: move_bp = max(100, saturating(10000/lev_floor - mm_bp)).
# nt-ladder does NOT port liquidation (dead at leverage 1, see lib.rs
# "NOT ported" note), so there is no Rust gate to mirror here; nt-risk has
# no liquidation concept. Whole-leverage U32 only (TS lev is float).
#
# PRECEDENCE FINDING (not hidden): TS ladder `settleBoundaryExit` checks
# liquidation BEFORE the stop boundary, so code order is liq-first on a
# candle touching both. `stop_before_liq` below is therefore NOT a claim
# about TS code order; it is the precondition under which a stop-first
# ordering is sound: liquidation disabled, or the stop's adverse move is
# strictly nearer than the liquidation move (so on a monotonic adverse
# path the stop level is reached first). A tie is NOT before (TS would
# attribute the close to liquidation).
#
# PROVABILITY LIMIT (explicit): symbolic U32 comparisons do not reduce, so
# the universal `lev <= 1 => disabled` and `liq_move_bp >= 100` are pinned
# definitionally (liq_move_bp IS `U32.max(raw, 100)`, see
# liq_move_bp_floor_is_100) plus concrete boundary cases — the checker
# proves defeq and the concrete values, not symbolic arithmetic. The
# concrete cases cover lev 0/1/2 (disabled boundary), lev 2 no-mm (5000bp),
# lev 1000 (raw 10bp floored to 100), and mm eating the move to the floor.

def liq_enabled(lev: U32) -> Bool:
  U32.is_gt(lev_floor(lev), {1 : U32})

def liq_move_bp(lev: U32, mm_bp: U32) -> U32:
  U32.max(shortfall(U32.div({10000 : U32}, lev_floor(lev)), mm_bp), {100 : U32})

def stop_before_liq(stop_move_bp: U32, +lev: U32, mm_bp: U32) -> Bool:
  Bool.or(Bool.not(liq_enabled(lev)), U32.is_lt(stop_move_bp, liq_move_bp(lev, mm_bp)))

law liq_disabled_at_leverage_one:
  { liq_enabled({1 : U32}) == False{} : Bool }

law liq_disabled_at_leverage_zero:
  { liq_enabled({0 : U32}) == False{} : Bool }

law liq_enabled_at_leverage_two:
  { liq_enabled({2 : U32}) == True{} : Bool }

law liq_move_bp_floor_is_100:
  for lev: U32
  for mm_bp: U32
  { liq_move_bp(lev, mm_bp) == U32.max(shortfall(U32.div({10000 : U32}, lev_floor(lev)), mm_bp), {100 : U32}) : U32 }

law liq_move_bp_lev2_no_mm:
  { liq_move_bp({2 : U32}, {0 : U32}) == {5000 : U32} : U32 }

law liq_move_bp_floor_binds_at_high_lev:
  { liq_move_bp({1000 : U32}, {0 : U32}) == {100 : U32} : U32 }

law liq_move_bp_mm_eats_move_to_floor:
  { liq_move_bp({2 : U32}, {4950 : U32}) == {100 : U32} : U32 }

law stop_before_liq_def:
  for stop_move_bp: U32
  for lev: U32
  for mm_bp: U32
  { stop_before_liq(stop_move_bp, lev, mm_bp) == Bool.or(Bool.not(liq_enabled(lev)), U32.is_lt(stop_move_bp, liq_move_bp(lev, mm_bp))) : Bool }

law stop_before_liq_when_liq_disabled:
  { stop_before_liq({6000 : U32}, {1 : U32}, {0 : U32}) == True{} : Bool }

law stop_before_liq_when_stop_nearer:
  { stop_before_liq({1000 : U32}, {2 : U32}, {0 : U32}) == True{} : Bool }

law stop_before_liq_false_when_stop_farther:
  { stop_before_liq({6000 : U32}, {2 : U32}, {0 : U32}) == False{} : Bool }

law stop_before_liq_false_on_tie:
  { stop_before_liq({5000 : U32}, {2 : U32}, {0 : U32}) == False{} : Bool }

def liq_disabled_at_leverage_one():
  {==}

def liq_disabled_at_leverage_zero():
  {==}

def liq_enabled_at_leverage_two():
  {==}

def liq_move_bp_floor_is_100(lev, mm_bp):
  {==}

def liq_move_bp_lev2_no_mm():
  {==}

def liq_move_bp_floor_binds_at_high_lev():
  {==}

def liq_move_bp_mm_eats_move_to_floor():
  {==}

def stop_before_liq_def(stop_move_bp, lev, mm_bp):
  {==}

def stop_before_liq_when_liq_disabled():
  {==}

def stop_before_liq_when_stop_nearer():
  {==}

def stop_before_liq_false_when_stop_farther():
  {==}

def stop_before_liq_false_on_tie():
  {==}
