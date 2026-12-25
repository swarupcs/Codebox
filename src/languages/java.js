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
  image: 'codebox/java:17',
};
