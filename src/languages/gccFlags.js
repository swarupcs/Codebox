// Compiler flags shared by C and C++. docker/worker/Dockerfile reads this file
// too, because the precompiled C++ header only works with identical flags.

// Same results on every processor. Both are already how x86-64 behaves; on ARM,
// gcc makes `char` unsigned and may round a * b + c once instead of twice.
const flags = ['-O2', '-fsigned-char', '-ffp-contract=off'];

// An integer division by zero stops the program on x86-64 (SIGFPE), but just
// gives 0 on ARM. This makes it stop there too, with a SIGTRAP that the isolate
// executor reports as SIGFPE.
if (process.arch === 'arm64') {
  flags.push('-fsanitize=integer-divide-by-zero', '-fsanitize-undefined-trap-on-error');
}

export const GCC_FLAGS = flags.join(' ');
