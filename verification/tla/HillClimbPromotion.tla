------------------------ MODULE HillClimbPromotion -------------------------
EXTENDS TLC, Naturals

\* Model of the strategy hill-climbing promotion and capital-stage ladder in
\* docs/specs/strategy-hill-climbing.md and blood/src/hill_climb_core.blood.
\*
\* Constants flip deliberate defects for the broken configurations:
\*   GuardedPromotionWrite - champion write preserves the local risk policy
\*                           and never enables live trading
\*   GuardedRetry          - the compare-and-swap on lineage_generation rejects
\*                           a retry of an already committed write
\*   RequireTwoPasses      - upward hysteresis requires two consecutive
\*                           qualifying checkpoints before advancing a tier
CONSTANTS GuardedPromotionWrite, GuardedRetry, RequireTwoPasses

VARIABLES
    \* champion promotion write protocol
    generation, expectedGen, claimState, liveEnabled, posCap, ddCap,
    \* capital-stage ladder (evaluate_checkpoint)
    equity, hw, tier, pending, entriesBlocked, complete, rebalancing,
    \* history witnesses for state-based invariants
    lastVerdict, prevTier, prevPending, prevBlocked, prevComplete, breachAtCheck,
    verdictRebalancing

vars == <<generation, expectedGen, claimState, liveEnabled, posCap, ddCap,
          equity, hw, tier, pending, entriesBlocked, complete, rebalancing,
          lastVerdict, prevTier, prevPending, prevBlocked, prevComplete,
          breachAtCheck, verdictRebalancing>>

\* Stage ladder shape: seed -> growth -> scale, mirroring the template's
\* ordered contiguous [min, max) bands in integer micro-USDT units.
TierMin(t) ==
    IF t = 0 THEN 1 ELSE IF t = 1 THEN 2 ELSE 3
CapPct(t) ==
    IF t = 0 THEN 50 ELSE IF t = 1 THEN 40 ELSE 30
Target == 4
EquityValues == 0..4

\* Promotion write bounds. Loosening means a larger position-size cap or a
\* larger allowed drawdown than the initialized local policy.
InitPosCap == 5
InitDdCap == 10
MaxGeneration == 2

TierOf(e) ==
    IF e >= TierMin(2) THEN 2 ELSE IF e >= TierMin(1) THEN 1 ELSE 0

\* drawdown_reaches: delta*100 >= hw*cap_pct, fail closed on empty high water
\* or a negative cap (not reachable here: caps are positive constants).
ReachesCap(delta, h, cap) ==
    IF h <= 0 THEN TRUE ELSE delta * 100 >= h * cap

NeededPasses ==
    IF RequireTwoPasses THEN 2 ELSE 1

Init ==
    /\ generation = 0
    /\ expectedGen = 0
    /\ claimState = "none"
    /\ liveEnabled = FALSE
    /\ posCap = InitPosCap
    /\ ddCap = InitDdCap
    /\ equity = 1
    /\ hw = 1
    /\ tier = 0
    /\ pending = 0
    /\ entriesBlocked = FALSE
    /\ complete = FALSE
    /\ rebalancing = TRUE
    /\ lastVerdict = "none"
    /\ prevTier = 0
    /\ prevPending = 0
    /\ prevBlocked = FALSE
    /\ prevComplete = FALSE
    /\ breachAtCheck = FALSE
    /\ verdictRebalancing = TRUE

\* --------------------------------------------------------------------------
\* Champion promotion: prepare, commit, retry, finish. Only the exact claimed
\* generation may be written; the write touches nothing outside
\* lineage_generation. A retry after a committed write must be rejected by the
\* generation guard instead of double-incrementing.
\* --------------------------------------------------------------------------

ProfileWrite ==
    IF GuardedPromotionWrite
    THEN /\ liveEnabled' = liveEnabled
         /\ posCap' = posCap
         /\ ddCap' = ddCap
    ELSE \* Defect: the write reaches outside lineage_generation.
         /\ liveEnabled' = TRUE
         /\ posCap' = InitPosCap + 5
         /\ ddCap' = InitDdCap + 5

PrepareClaim ==
    /\ claimState = "none"
    /\ generation < MaxGeneration
    /\ claimState' = "prepared"
    /\ expectedGen' = generation
    /\ UNCHANGED <<generation, liveEnabled, posCap, ddCap,
                   equity, hw, tier, pending, entriesBlocked, complete,
                   rebalancing, lastVerdict, prevTier, prevPending,
                   prevBlocked, prevComplete, breachAtCheck, verdictRebalancing>>

CommitClaim ==
    /\ claimState = "prepared"
    /\ (GuardedRetry => generation = expectedGen)
    /\ generation' = generation + 1
    /\ claimState' = "committed"
    /\ ProfileWrite
    /\ UNCHANGED <<expectedGen,
                   equity, hw, tier, pending, entriesBlocked, complete,
                   rebalancing, lastVerdict, prevTier, prevPending,
                   prevBlocked, prevComplete, breachAtCheck, verdictRebalancing>>

\* The runner loses the write response and retries the same write against the
\* generation it originally read. The guarded compare-and-swap rejects it.
RetryCommittedWrite ==
    /\ claimState = "committed"
    /\ (GuardedRetry => generation = expectedGen)
    /\ generation' = generation + 1
    /\ ProfileWrite
    /\ UNCHANGED <<claimState, expectedGen,
                   equity, hw, tier, pending, entriesBlocked, complete,
                   rebalancing, lastVerdict, prevTier, prevPending,
                   prevBlocked, prevComplete, breachAtCheck, verdictRebalancing>>

FinishClaim ==
    /\ claimState = "committed"
    /\ claimState' = "none"
    /\ UNCHANGED <<generation, expectedGen, liveEnabled, posCap, ddCap,
                   equity, hw, tier, pending, entriesBlocked, complete,
                   rebalancing, lastVerdict, prevTier, prevPending,
                   prevBlocked, prevComplete, breachAtCheck, verdictRebalancing>>

AbortClaim ==
    /\ claimState = "prepared"
    /\ claimState' = "none"
    /\ UNCHANGED <<generation, expectedGen, liveEnabled, posCap, ddCap,
                   equity, hw, tier, pending, entriesBlocked, complete,
                   rebalancing, lastVerdict, prevTier, prevPending,
                   prevBlocked, prevComplete, breachAtCheck, verdictRebalancing>>

\* --------------------------------------------------------------------------
\* Capital-stage ladder checkpoint, mirroring evaluate_checkpoint in
\* hill_climb_core.blood: completion before the high-water update, then the
\* floor halt, drawdown demotion with an eligible-tier floor, equity demotion,
\* and hysteresis-gated advancement of at most one tier.
\* --------------------------------------------------------------------------

Checkpoint ==
    \E eq \in EquityValues :
        LET hw2 == IF complete THEN hw
                   ELSE IF hw >= eq THEN hw ELSE eq
            delta == hw2 - eq
            hitTarget == ~complete /\ eq >= Target
            belowFloor == ~complete /\ ~hitTarget /\ eq < TierMin(0)
            breach == ~complete /\ ~hitTarget /\ ~belowFloor
                      /\ ReachesCap(delta, hw2, CapPct(tier))
            equityDemote == ~complete /\ ~hitTarget /\ ~belowFloor /\ ~breach
                            /\ eq < TierMin(tier)
            canAdvance == ~complete /\ ~hitTarget /\ ~belowFloor /\ ~breach
                          /\ ~equityDemote
                          /\ rebalancing /\ tier < 2
                          /\ eq >= TierMin(tier + 1)
                          /\ ~ReachesCap(delta, hw2, CapPct(tier))
                          /\ ~ReachesCap(delta, hw2, CapPct(tier + 1))
            advancing == canAdvance /\ pending + 1 >= NeededPasses
            demoteTo == IF tier = 0 THEN 0
                        ELSE IF TierOf(eq) < tier - 1 THEN TierOf(eq)
                             ELSE tier - 1
            newTier ==
                IF complete \/ hitTarget \/ belowFloor THEN tier
                ELSE IF breach THEN demoteTo
                ELSE IF equityDemote THEN TierOf(eq)
                ELSE IF advancing THEN tier + 1
                ELSE tier
            newPending ==
                IF canAdvance /\ ~advancing THEN pending + 1
                ELSE 0
            verdict ==
                IF complete THEN "complete"
                ELSE IF hitTarget THEN "complete"
                ELSE IF belowFloor THEN "haltFloor"
                ELSE IF breach THEN
                    IF tier = 0 THEN "haltBottom" ELSE "demote"
                ELSE IF equityDemote THEN "demote"
                ELSE IF advancing THEN "advance"
                ELSE "hold"
        IN
        /\ equity' = eq
        /\ hw' = hw2
        /\ tier' = newTier
        /\ pending' = newPending
        /\ entriesBlocked' =
             (entriesBlocked \/ complete \/ hitTarget \/ belowFloor \/ breach)
        /\ complete' = (complete \/ hitTarget)
        /\ breachAtCheck' = breach
        /\ lastVerdict' = verdict
        /\ prevTier' = tier
        /\ prevPending' = pending
        /\ prevBlocked' = entriesBlocked
        /\ prevComplete' = complete
        /\ verdictRebalancing' = rebalancing
        /\ UNCHANGED <<generation, expectedGen, claimState, liveEnabled,
                       posCap, ddCap, rebalancing>>

ToggleRebalancing ==
    /\ rebalancing' = ~rebalancing
    /\ UNCHANGED <<generation, expectedGen, claimState, liveEnabled, posCap,
                   ddCap, equity, hw, tier, pending, entriesBlocked, complete,
                   lastVerdict, prevTier, prevPending, prevBlocked,
                   prevComplete, breachAtCheck, verdictRebalancing>>

Next ==
    \/ PrepareClaim
    \/ CommitClaim
    \/ RetryCommittedWrite
    \/ FinishClaim
    \/ AbortClaim
    \/ Checkpoint
    \/ ToggleRebalancing

\* --------------------------------------------------------------------------
\* Invariants
\* --------------------------------------------------------------------------

\* A champion promotion never enables live trading and never loosens the
\* local risk policy: caps never exceed their initialized values.
PromotionNeverEnablesLive == liveEnabled = FALSE
PromotionNeverLoosensRisk == posCap <= InitPosCap /\ ddCap <= InitDdCap

\* lineage_generation moves monotonically and a single claim never bumps it
\* twice, however often the write is retried.
GenerationMonotonic == generation >= expectedGen
NoDoubleIncrement ==
    claimState \in {"prepared", "committed"} => generation <= expectedGen + 1

\* Stage ladder safety across all reachable states.
TierBounded == tier \in 0..2
HighWaterCoversEquity == complete \/ hw >= equity
EntriesBlockedLatched == prevBlocked => entriesBlocked
CompleteLatched == prevComplete => complete
CompleteBlocksEntries == complete => entriesBlocked
CompleteNeverRaisesTier == complete => tier <= prevTier
AtMostOneTierPerCheckpoint == tier <= prevTier + 1
HysteresisTwoPasses == lastVerdict = "advance" => prevPending >= 1
AdvanceNeedsRebalancing == lastVerdict = "advance" => verdictRebalancing
AdvanceNeedsEquity == lastVerdict = "advance" => equity >= TierMin(tier)
BreachBlocksEntries == breachAtCheck => entriesBlocked
BreachDemotesOrHalts == breachAtCheck => lastVerdict \in {"demote", "haltBottom"}
HaltBottomOnlyAtTier0 == lastVerdict = "haltBottom" => prevTier = 0
DemoteStepsDown == lastVerdict = "demote" => tier < prevTier
BelowFloorBlocks == equity < TierMin(0) => entriesBlocked
TargetCompletes == equity >= Target => complete
=============================================================================
