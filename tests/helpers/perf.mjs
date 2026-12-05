// Wall-clock speed bounds for the tests. Shared CI runners are 3 to 10 times slower than a developer machine, and
// differently so per input and per moment, so a tight time limit there fails on the machine, not the code.
// With AIEOS_PERF=1 the tight bounds apply (run it on a quiet machine); without it every hostile input still runs and
// its decision is still checked, and the only time limit is a hang guard of 10 s.
export const PERF = process.env.AIEOS_PERF === '1';

/** The bound in ms with AIEOS_PERF=1, otherwise the 10 s hang guard. */
export const bound = (ms) => (PERF ? ms : 10000);
