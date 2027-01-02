------------------------- MODULE PaperLedgerWriter -------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS AllowTwoWriters, ReapplyOnRestart
VARIABLES owners, committed, pending, applied, prepared, halted, haltEvidence

Ledgers == {"gridA", "gridB"}
Writers == {"writerA", "writerB"}
FillIds == {1, 2}
Ids(log) == {log[i] : i \in 1..Len(log)}

\* Committed exit effects and retained confirmations are durable; a
\* prepared simulation and the writer's view of booked effects are not.
Evidence(l) == Ids(committed[l]) \cup (FillIds \cap {pending[l]})

Init ==
    /\ owners = [l \in Ledgers |-> {}]
    /\ committed = [l \in Ledgers |-> <<>>]
    /\ pending = [l \in Ledgers |-> 0]
    /\ applied = [l \in Ledgers |-> <<>>]
    /\ prepared = [l \in Ledgers |-> 0]
    /\ halted = FALSE
    /\ haltEvidence = [l \in Ledgers |-> {}]

\* Start (including takeover after a crash) with the same input identities.
\* Load only booked effects. Retained confirmations are replayed separately.
Start(l, w) ==
    /\ owners[l] = {}
    /\ owners' = [owners EXCEPT ![l] = {w}]
    /\ applied' = [applied EXCEPT ![l] =
         IF ReapplyOnRestart /\ Len(committed[l]) > 0
         THEN Append(committed[l], committed[l][1])
         ELSE committed[l]]
    /\ UNCHANGED <<committed, pending, prepared, halted, haltEvidence>>

SecondWriter(l, w) ==
    /\ AllowTwoWriters
    /\ owners[l] # {}
    /\ w \notin owners[l]
    /\ owners' = [owners EXCEPT ![l] = @ \cup {w}]
    /\ UNCHANGED <<committed, pending, applied, prepared, halted, haltEvidence>>

Prepare(l, w, f) ==
    /\ w \in owners[l]
    /\ ~halted
    /\ prepared[l] = 0
    /\ pending[l] = 0
    /\ f \notin Ids(committed[l])
    /\ prepared' = [prepared EXCEPT ![l] = f]
    /\ UNCHANGED <<owners, committed, pending, applied, halted, haltEvidence>>

\* An already confirmed exit with an uncommitted local booking can instead
\* be retained durably. The halt never authorizes a new confirmation.
RetainConfirmation(l, w) ==
    /\ w \in owners[l]
    /\ ~halted
    /\ prepared[l] # 0
    /\ pending[l] = 0
    /\ pending' = [pending EXCEPT ![l] = prepared[l]]
    /\ prepared' = [prepared EXCEPT ![l] = 0]
    /\ UNCHANGED <<owners, committed, applied, halted, haltEvidence>>

Book(l, w, f) ==
    /\ w \in owners[l]
    /\ (pending[l] = f \/ (~halted /\ prepared[l] = f))
    /\ f \notin Ids(committed[l])
    /\ committed' = [committed EXCEPT ![l] = Append(@, f)]
    /\ applied' = [applied EXCEPT ![l] = Append(@, f)]
    /\ pending' = [pending EXCEPT ![l] = 0]
    /\ prepared' = [prepared EXCEPT ![l] = 0]
    /\ UNCHANGED <<owners, halted, haltEvidence>>

Halt ==
    /\ ~halted
    /\ halted' = TRUE
    /\ haltEvidence' = [l \in Ledgers |-> Evidence(l)]
    /\ UNCHANGED <<owners, committed, pending, applied, prepared>>

Crash(l) ==
    /\ owners[l] # {}
    /\ owners' = [owners EXCEPT ![l] = {}]
    /\ applied' = [applied EXCEPT ![l] = <<>>]
    /\ prepared' = [prepared EXCEPT ![l] = 0]
    /\ UNCHANGED <<committed, pending, halted, haltEvidence>>

Next ==
    \/ Halt
    \/ \E l \in Ledgers : Crash(l)
    \/ \E l \in Ledgers, w \in Writers :
         Start(l, w) \/ SecondWriter(l, w) \/ RetainConfirmation(l, w)
    \/ \E l \in Ledgers, w \in Writers, f \in FillIds :
         Prepare(l, w, f) \/ Book(l, w, f)

SingleWriter == \A l \in Ledgers : Cardinality(owners[l]) <= 1

NoDuplicateFill ==
    \A l \in Ledgers :
        /\ Len(committed[l]) = Cardinality(Ids(committed[l]))
        /\ Len(applied[l]) = Cardinality(Ids(applied[l]))

\* The durable log is unchanged while the ledger is offline.
RestartPreservesCommitted ==
    \A l \in Ledgers : owners[l] # {} => applied[l] = committed[l]

NoNewFillAfterHalt ==
    halted => \A l \in Ledgers : Evidence(l) = haltEvidence[l]
=============================================================================
