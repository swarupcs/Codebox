import java.io.*;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * Runs a Java program once per test case in one JVM. See README.md in this
 * directory. Every case gets its own class loader, so static fields start fresh.
 */
@SuppressWarnings("removal")
public class RunMany {
    /** Thrown out of System.exit(); an Error, so ordinary catch blocks let it through. */
    static final class Exit extends ThreadDeath {
        final int code;
        Exit(int code) { this.code = code; }
    }

    /** Collects output up to the limit, then marks the case as failed. */
    static final class Output extends ByteArrayOutputStream {
        final int limit;
        volatile boolean overflow;
        Output(int limit) { this.limit = limit; }
        @Override public synchronized void write(int b) {
            if (count + 1 > limit) overflow = true; else super.write(b);
        }
        @Override public synchronized void write(byte[] b, int off, int len) {
            if (count + len > limit) overflow = true; else super.write(b, off, len);
        }
    }

    static volatile boolean running;
    static volatile Integer exitCode;
    static volatile boolean failed;

    public static void main(String[] args) throws Exception {
        double cpuLimit = Double.parseDouble(args[1]);
        double wallLimit = Double.parseDouble(args[2]);
        int outputLimit = Integer.parseInt(args[3]) * 1024;
        String mainClass = args[4];
        String[] programArgs = java.util.Arrays.copyOfRange(args, 5, args.length);

        URL[] box = { Path.of("").toAbsolutePath().toUri().toURL() };
        List<URL> libraries = new ArrayList<>();
        File[] jars = new File("/usr/local/lib/java").listFiles((dir, name) -> name.endsWith(".jar"));
        if (jars != null) for (File jar : jars) libraries.add(jar.toURI().toURL());
        ClassLoader platform = ClassLoader.getPlatformClassLoader();
        URLClassLoader shared = new URLClassLoader(libraries.toArray(new URL[0]), platform);

        OutputStream results = new FileOutputStream(FileDescriptor.out);
        System.setSecurityManager(new SecurityManager() {
            @Override public void checkPermission(java.security.Permission p) {}
            @Override public void checkPermission(java.security.Permission p, Object context) {}
            @Override public void checkExit(int status) {
                if (!running) return;
                exitCode = status;
                throw new Exit(status);
            }
        });

        DataInputStream tests = new DataInputStream(new BufferedInputStream(Files.newInputStream(Path.of(args[0]))));
        while (true) {
            byte[] header = tests.readNBytes(4);
            if (header.length < 4) break;
            int length = (header[0] & 255) | (header[1] & 255) << 8 | (header[2] & 255) << 16 | (header[3] & 255) << 24;
            byte[] input = tests.readNBytes(length);

            Output out = new Output(outputLimit), err = new Output(outputLimit);
            PrintStream outStream = new PrintStream(out, false, Charset.defaultCharset());
            PrintStream errStream = new PrintStream(err, false, Charset.defaultCharset());
            System.setIn(new BufferedInputStream(new ByteArrayInputStream(input)));
            System.setOut(outStream);
            System.setErr(errStream);
            exitCode = null;
            failed = false;

            ThreadGroup group = new ThreadGroup("main");
            URLClassLoader loader = new URLClassLoader(box, shared);
            Thread thread = new Thread(group, () -> {
                try {
                    Method main = Class.forName(mainClass, true, loader).getMethod("main", String[].class);
                    main.setAccessible(true);
                    main.invoke(null, (Object) programArgs);
                } catch (InvocationTargetException e) {
                    if (!(e.getCause() instanceof Exit)) failed = true;
                } catch (Throwable e) {
                    if (!(e instanceof Exit)) failed = true;
                }
            }, "main");
            thread.setContextClassLoader(loader);

            long cpuBefore = cpuTicks();
            long start = System.nanoTime();
            running = true;
            thread.start();
            boolean finished = join(thread, start, cpuBefore, cpuLimit, wallLimit);
            // As the JVM does at exit: wait for the other non-daemon threads
            while (finished && exitCode == null) {
                Thread other = nonDaemon(group);
                if (other == null) break;
                finished = join(other, start, cpuBefore, cpuLimit, wallLimit);
            }
            long wall = (System.nanoTime() - start) / 1000;
            running = false;
            outStream.flush();
            errStream.flush();

            boolean ok = finished && !failed && !out.overflow && !err.overflow && (exitCode == null || exitCode == 0);
            // Not OK: the worker runs this case again on its own
            if (!ok) Runtime.getRuntime().halt(0);

            // Case threads share the JVM, so CPU time per case is only known to
            // the clock tick; elapsed time is the closest upper bound.
            byte[] line = ("#case OK 0 " + wall + " " + wall + " 0 " + out.size() + " " + err.size() + "\n")
                .getBytes(StandardCharsets.US_ASCII);
            ByteArrayOutputStream record = new ByteArrayOutputStream(line.length + out.size() + err.size());
            record.write(line);
            out.writeTo(record);
            err.writeTo(record);
            record.writeTo(results);
            loader.close();

            // Threads that outlive their case would run into the next one
            if (group.activeCount() > 0) Runtime.getRuntime().halt(0);
        }
        Runtime.getRuntime().halt(0);
    }

    /** False if the time limit passed before the thread ended. */
    static boolean join(Thread thread, long start, long cpuBefore, double cpuLimit, double wallLimit)
            throws Exception {
        while (true) {
            double wall = (System.nanoTime() - start) / 1e9;
            double left = Math.min(cpuLimit - wall, wallLimit - wall);
            if (left <= 0) {
                left = Math.min(cpuLimit - (cpuTicks() - cpuBefore) / 100.0, wallLimit - wall);
                if (left <= 0) return !thread.isAlive();
            }
            thread.join((long) (left * 1000) + 1);
            if (!thread.isAlive()) return true;
        }
    }

    static Thread nonDaemon(ThreadGroup group) {
        Thread[] threads = new Thread[group.activeCount() + 16];
        int n = group.enumerate(threads);
        for (int i = 0; i < n; i++) if (!threads[i].isDaemon()) return threads[i];
        return null;
    }

    /** CPU time of this process in clock ticks (1/100 s). */
    static long cpuTicks() throws IOException {
        String stat = Files.readString(Path.of("/proc/self/stat"));
        String[] fields = stat.substring(stat.lastIndexOf(')') + 2).split(" ");
        return Long.parseLong(fields[11]) + Long.parseLong(fields[12]);
    }
}
