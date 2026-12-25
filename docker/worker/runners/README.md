# Test-case runners

Each runner executes one program against many inputs inside a single sandbox,
so a submission with 1,000 test cases starts its runtime once, not 1,000 times.
They are used by `src/executor/IsolateExecutor.js` (`runBatch`).

    <runner> <tests file> <cpu limit, s> <wall limit, s> <output limit, KB> <program...>

**Tests file:** for each case, a 4-byte little-endian length and that many bytes of stdin.

**Result (stdout):** for each finished case, in order, this line followed by the
raw stdout and stderr bytes:

    #case <kind> <code> <cpu us> <wall us> <memory KB> <stdout bytes> <stderr bytes>

`kind` is `OK`, `RE` (exit code), `SG` (signal), `TO` (time limit) or `ML` (memory limit).

| Runner | Isolation between cases | Reports |
|---|---|---|
| `runmany.c` (C, C++) | new process | every verdict |
| `runmany.py` | process forked from a warm interpreter | `OK` only |
| `RunMany.java` | new class loader and thread, same JVM | `OK` only |
| `runmany.cjs` | new module scope and globals, same process | `OK` only |

The last three stop at the first case that is not `OK`; the worker then runs that
case the normal way, in a fresh process, and uses that verdict.

The submitted code runs as the same user as its runner, so it could forge these
records. It gains nothing by it: expected outputs are never in the sandbox, and
the total time is limited by isolate.
