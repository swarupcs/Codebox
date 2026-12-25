// Faster javac startup; these affect only the compiler, not the submitted program.
// javac.jsa is built in docker/worker/Dockerfile and silently ignored if missing.
const JAVAC_JVM_FLAGS = [
  '-J-XX:SharedArchiveFile=/usr/local/lib/javac.jsa',
  '-J-XX:TieredStopAtLevel=1',
  '-J-XX:+UseSerialGC',
].join(' ');

export default {
  id: 62,
  name: 'Java (OpenJDK 17)',
  is_archived: false,
  source_file: 'Main.java',
  compile_cmd: `javac ${JAVAC_JVM_FLAGS} -cp .:/usr/local/lib/java/* *.java`,
  run_cmd: 'java -cp .:/usr/local/lib/java/* Main',
  test_runner: 'java',
  image: 'codebox/java:17',
  // Added after `java` by the isolate executor. The JVM cannot see the sandbox's
  // memory limit, so without -Xmx it lets garbage pile up until it is killed.
  // -Xss: 1 MB overflows at ~10k frames; much above 16 MB, endless recursion
  // runs out of memory before it can report a StackOverflowError.
  run_flags: '-XX:+UseSerialGC -Xss16m -Xmx{heap_mb}m',
  runtime_overhead_mb: 37,
};
