// The pool's express lane: constants shared by the pool, `wf-run` and the pool gate. Import-free on
// purpose: the gate runs on every Bash call and must not load the pool for a number.

/** A request of at most this many threads (no lock) may take the express lane; also the lane's total. */
export const EXPRESS_MAX_THREADS = 2;
/** How long an express lease stays outside the budget the ordinary queue sees; then it is an ordinary lease. */
export const EXPRESS_WINDOW_MS = 60_000;
/** The lane is open while the measured load is below the logical cpus minus this many. */
export const EXPRESS_CPU_RESERVE = 4;
