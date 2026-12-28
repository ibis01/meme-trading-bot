# MB-00D — bounded v2 fictional timed child proof

This additions-only milestone uses the existing finite fictional scheduler
without changing its v1 behavior or production runtime. The new isolated child
accepts a pinned v2 manifest digest, exact expected step index and exact
expected receipt count (2*index or 2*index+1). It checks the loopback scratch
database name, full immutable evidence and durable control before any append.
A child never initializes, binds, starts or stops an account.

An opportunity in the timed queue is not a durable job identity: the caller
must derive an explicit step/prefix from verified ledger state. The child can
send only its two immutable commands. A stale prefix refuses; a concurrent
duplicate can at most replay the same existing commands, never advance the
next step. Control is checked at every atomic append by the existing durable
store. The parent validates the returned digest, task identity, synthetic
quota, exact receipt count, pending step and result/status consistency before
passing the result to the existing scheduler. Unknown results stop the
schedule rather than silently requeue.

The launcher uses only its own scratch child with explicit small test
environment and bounded 5-second deadline, kills timed-out child and awaits
actual close. No external network, production entrypoint, credentials, order
execution or real clock-derived market observations. The scratch PostgreSQL
connection is explicitly loopback and never a real user database.

Actual CI integration test: crash exit77 after committed reserve; verify
UNKNOWN stops the queue, missing disposable database refusal changes nothing,
explicit reconnect/resume only while ACTIVE, complete exactly the selected
step, reject stale previous step before it can advance next step, finish the
remaining step via finite scheduler, exact evidence/ledger parity. Separate
account crash then terminal STOPPED proves resumed and stale child requests
refuse and preserve the pending reservation. Forged task digest refuses
without progress.

This does not make the seven-day paper trial ready. The queue is still
ephemeral within this test parent, not a durable Redis job claim/recovery
system; no automatic resume after UNKNOWN/STOPPED and no 168-hour schedule.
A separate durable queue admission/lease/recovery proof and actual authorized
read-only timestamped data/fee/source quota verification are required.
No paid calls, live trades or deployment.
