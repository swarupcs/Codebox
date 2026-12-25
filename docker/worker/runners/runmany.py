"""Runs a Python program once per test case. See README.md in this directory.

The interpreter, common modules and compiled source are prepared once; every
case then runs in its own forked copy of that state.
"""
import atexit
import gc
import os
import resource
import select
import signal
import struct
import sys
import threading
import time
import types

# Imported ahead only to make the program's own imports instant
import bisect, collections, copy, functools, heapq, io, itertools, json, math, operator, random, re, string, typing  # noqa: F401,E401


def run_program(code, path, argv):
    """In the forked child. Never returns."""
    status = 1
    try:
        main = types.ModuleType('__main__')
        main.__file__ = path
        sys.modules['__main__'] = main
        sys.argv = argv
        sys.path[0] = os.path.dirname(os.path.abspath(path))
        try:
            exec(code, main.__dict__)
            status = 0
        except SystemExit as e:
            status = 0 if e.code is None or e.code == 0 else 1
        threading._shutdown()
        atexit._run_exitfuncs()
        sys.stdout.flush()
        sys.stderr.flush()
    except BaseException:
        status = 1
    finally:
        os._exit(status)


def wait(pid, cpu_limit, wall_limit, start):
    """True once the process has ended, False if it ran out of time."""
    cpu_clock = (~pid << 3) | 2  # the process CPU-time clock, as in clock_getcpuclockid(3)
    pidfd = os.pidfd_open(pid)
    try:
        poll = select.poll()
        poll.register(pidfd, select.POLLIN)
        while True:
            left = min(cpu_limit - time.clock_gettime(cpu_clock), start + wall_limit - time.monotonic())
            if left <= 0:
                return False
            if poll.poll(left * 1000 + 1):
                return True
    finally:
        os.close(pidfd)


def read_all(fd):
    size = os.fstat(fd).st_size
    return os.pread(fd, size, 0) if size else b''


def write_all(fd, data):
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def main():
    tests_path, cpu_limit, wall_limit, fsize_kb, path = sys.argv[1:6]
    cpu_limit, wall_limit, fsize = float(cpu_limit), float(wall_limit), int(fsize_kb) * 1024
    with open(path, 'rb') as f:
        code = compile(f.read(), path, 'exec', dont_inherit=True)
    tests = open(tests_path, 'rb')
    results = os.dup(1)
    gc.collect()
    gc.freeze()

    while True:
        header = tests.read(4)
        if len(header) < 4:
            return
        data = tests.read(struct.unpack('<I', header)[0])
        files = [os.memfd_create(name) for name in ('stdin', 'stdout', 'stderr')]
        write_all(files[0], data)
        os.lseek(files[0], 0, os.SEEK_SET)

        start = time.monotonic()
        pid = os.fork()
        if pid == 0:
            for target, fd in enumerate(files):
                os.dup2(fd, target)
            os.closerange(3, results + 10)
            resource.setrlimit(resource.RLIMIT_FSIZE, (fsize, fsize))
            run_program(code, path, sys.argv[5:])

        ended = wait(pid, cpu_limit, wall_limit, start)
        os.kill(-1, signal.SIGKILL)  # the program and anything it left running; never this process
        _, status, usage = os.wait4(pid, 0)
        wall = time.monotonic() - start
        cpu = usage.ru_utime + usage.ru_stime
        if not ended or status != 0 or cpu > cpu_limit:
            return  # the worker runs this case again on its own

        out, err = read_all(files[1]), read_all(files[2])
        for fd in files:
            os.close(fd)
        write_all(results, b'#case OK 0 %d %d %d %d %d\n' % (
            cpu * 1e6, wall * 1e6, usage.ru_maxrss, len(out), len(err)) + out + err)


main()
