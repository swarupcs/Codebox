// Runs a native program once per test case. See README.md in this directory.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/sendfile.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static void die(const char *what) { perror(what); exit(1); }

static int64_t clock_us(clockid_t id) {
  struct timespec t;
  if (clock_gettime(id, &t)) return -1;
  return t.tv_sec * 1000000LL + t.tv_nsec / 1000;
}

// Copy n bytes between files at the current offset of `in`
static void copy(int out, int in, off_t n) {
  while (n > 0) {
    ssize_t k = sendfile(out, in, NULL, n);
    if (k <= 0) die("copy");
    n -= k;
  }
}

static int temp_file(const char *name) {
  int fd = memfd_create(name, MFD_CLOEXEC);
  if (fd < 0) die("memfd_create");
  return fd;
}

int main(int argc, char **argv) {
  if (argc < 6) return 2;
  int tests = open(argv[1], O_RDONLY | O_CLOEXEC);
  if (tests < 0) die("tests");
  int64_t cpu_limit = atof(argv[2]) * 1e6, wall_limit = atof(argv[3]) * 1e6;
  struct rlimit fsize = {atol(argv[4]) * 1024, atol(argv[4]) * 1024};
  int results = fcntl(1, F_DUPFD_CLOEXEC, 10);
  if (results < 0) die("dup");

  uint32_t len;
  while (read(tests, &len, 4) == 4) {
    int in = temp_file("stdin"), out = temp_file("stdout"), err = temp_file("stderr");
    copy(in, tests, len);
    lseek(in, 0, SEEK_SET);

    int64_t start = clock_us(CLOCK_MONOTONIC);
    pid_t pid = fork();
    if (pid < 0) die("fork");
    if (pid == 0) {
      dup2(in, 0); dup2(out, 1); dup2(err, 2);
      setrlimit(RLIMIT_FSIZE, &fsize);
      execv(argv[5], argv + 5);
      _exit(127);
    }

    int pidfd = syscall(SYS_pidfd_open, pid, 0);
    if (pidfd < 0) die("pidfd_open");
    clockid_t cpu_clock;
    if (clock_getcpuclockid(pid, &cpu_clock)) die("clock_getcpuclockid");
    int timed_out = 0;
    for (;;) {
      int64_t cpu = clock_us(cpu_clock), wall = clock_us(CLOCK_MONOTONIC) - start;
      int64_t left = cpu_limit - (cpu < 0 ? 0 : cpu);
      if (wall_limit - wall < left) left = wall_limit - wall;
      if (left <= 0) { timed_out = 1; break; }
      struct pollfd p = {pidfd, POLLIN, 0};
      if (poll(&p, 1, left / 1000 + 1) > 0) break;
    }
    // The program and anything it left running; never this process or init
    kill(-1, SIGKILL);
    int status;
    struct rusage use;
    while (wait4(pid, &status, 0, &use) < 0) if (errno != EINTR) die("wait4");
    while (waitpid(-1, NULL, WNOHANG) > 0) {}
    int64_t wall = clock_us(CLOCK_MONOTONIC) - start;
    int64_t cpu = (use.ru_utime.tv_sec + use.ru_stime.tv_sec) * 1000000LL
                + use.ru_utime.tv_usec + use.ru_stime.tv_usec;

    const char *kind = "OK";
    int code = 0;
    if (timed_out || cpu > cpu_limit) kind = "TO";
    else if (WIFSIGNALED(status)) {
      code = WTERMSIG(status);
      // Only the kernel's out-of-memory killer sends this; time limits are above
      kind = code == SIGKILL ? "ML" : "SG";
    } else if ((code = WEXITSTATUS(status))) kind = "RE";

    struct stat so, se;
    fstat(out, &so); fstat(err, &se);
    dprintf(results, "#case %s %d %lld %lld %ld %lld %lld\n", kind, code,
            (long long)cpu, (long long)wall, use.ru_maxrss, (long long)so.st_size, (long long)se.st_size);
    lseek(out, 0, SEEK_SET); copy(results, out, so.st_size);
    lseek(err, 0, SEEK_SET); copy(results, err, se.st_size);
    close(in); close(out); close(err); close(pidfd);
  }
  return 0;
}
