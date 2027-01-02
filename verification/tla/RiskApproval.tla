--------------------------- MODULE RiskApproval ---------------------------
EXTENDS TLC

CONSTANT GuardKillSwitch
VARIABLES risk, breakerOpen, killEngaged, drawdown, positionOpen, last

Init ==
    /\ risk = "approved"
    /\ breakerOpen = FALSE
    /\ killEngaged = FALSE
    /\ drawdown = "healthy"
    /\ positionOpen = FALSE
    /\ last = "idle"

\* A hard rejection mints no approval; throughput can halt an approved entry.
RiskOutcomes == {"approved", "rejected", "throughputHalt"}

ObserveRisk ==
    /\ risk' \in RiskOutcomes
    /\ last' = "idle"
    /\ UNCHANGED <<breakerOpen, killEngaged, drawdown, positionOpen>>

\* One capital pool: a trip opens the breaker; reset or UTC rollover clears it.
ChangeBreaker ==
    /\ breakerOpen' = ~breakerOpen
    /\ last' = "idle"
    /\ UNCHANGED <<risk, killEngaged, drawdown, positionOpen>>

ChangeKillSwitch ==
    /\ killEngaged' = ~killEngaged
    /\ last' = "idle"
    /\ UNCHANGED <<risk, breakerOpen, drawdown, positionOpen>>

\* Recovery below the limit does not clear the latch until a flat grid check
\* with the global switch disengaged.
ObserveDrawdown ==
    /\ \/ /\ drawdown # "breached"
          /\ drawdown' = "breached"
       \/ /\ drawdown = "breached"
          /\ drawdown' = "recoveredLatched"
       \/ /\ drawdown = "recoveredLatched"
          /\ ~positionOpen
          /\ ~killEngaged
          /\ drawdown' = "healthy"
    /\ last' = "idle"
    /\ UNCHANGED <<risk, breakerOpen, killEngaged, positionOpen>>

CanSubmit ==
    /\ risk = "approved"
    /\ ~breakerOpen
    /\ (~GuardKillSwitch \/ ~killEngaged)
    /\ drawdown = "healthy"

AttemptEntry ==
    /\ ~positionOpen
    /\ positionOpen' = CanSubmit
    /\ last' = IF CanSubmit THEN "submitted" ELSE "denied"
    /\ UNCHANGED <<risk, breakerOpen, killEngaged, drawdown>>

\* Breaker and drawdown halt entries, not normal grid exits. The global
\* switch does stop normal grid processing; reconciliation is out of scope.
ClosePosition ==
    /\ positionOpen
    /\ ~killEngaged
    /\ positionOpen' = FALSE
    /\ last' = "idle"
    /\ UNCHANGED <<risk, breakerOpen, killEngaged, drawdown>>

Next ==
    \/ ObserveRisk
    \/ ChangeBreaker
    \/ ChangeKillSwitch
    \/ ObserveDrawdown
    \/ AttemptEntry
    \/ ClosePosition

\* An entry is checked against its own gate snapshot, not against halts that
\* may be raised later, when the position is already open.
NoEntryWithoutApproval == last = "submitted" => risk # "rejected"
NoEntryDuringThroughputHalt == last = "submitted" => risk # "throughputHalt"
NoEntryWithOpenBreaker == last = "submitted" => ~breakerOpen
NoEntryWithEngagedKillSwitch == last = "submitted" => ~killEngaged
NoEntryDuringDrawdownHalt == last = "submitted" => drawdown = "healthy"
=============================================================================
