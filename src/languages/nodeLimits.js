// Added after `node` by the isolate executor. Node cannot see the sandbox's
// memory limit, so without a heap limit garbage piles up until it is killed.
// --stack-size (KB) is only safe because isolate leaves the native stack
// unlimited; elsewhere it would turn deep recursion into a segfault.
export const NODE_RUN_LIMITS = {
  run_flags: '--stack-size=60000 --max-old-space-size={heap_mb} --max-semi-space-size=8',
  runtime_overhead_mb: 45,
};
