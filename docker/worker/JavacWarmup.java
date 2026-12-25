import java.util.*;
import java.util.function.*;
import java.util.stream.*;

/**
 * Compiled once while building the worker image. The javac classes this loads
 * are saved to a class-data archive, so javac starts faster for submissions.
 * It only needs to touch the language features submissions commonly use.
 */
public class JavacWarmup {
    interface Shape { double area(); }
    record Circle(double r) implements Shape { public double area() { return Math.PI * r * r; } }
    enum Color { RED, GREEN }

    static class Node<T extends Comparable<T>> {
        T value;
        Node<T> next;
        Node(T value) { this.value = value; }
    }

    static int gcd(int a, int b) { return b == 0 ? a : gcd(b, a % b); }

    public static void main(String[] args) throws Exception {
        Scanner in = new Scanner(System.in);
        int[] nums = {3, 1, 2};
        Arrays.sort(nums);
        Map<Integer, List<String>> groups = new HashMap<>();
        for (int n : nums) groups.computeIfAbsent(n, k -> new ArrayList<>()).add("v" + n);
        PriorityQueue<int[]> queue = new PriorityQueue<>((x, y) -> x[0] - y[0]);
        queue.add(new int[] {gcd(12, 8), 1});
        Function<Integer, Integer> twice = x -> x * 2;
        String joined = IntStream.range(0, 3).boxed().map(twice).map(String::valueOf)
            .collect(Collectors.joining(","));
        var text = new StringBuilder(joined);
        switch (Color.RED) {
            case RED -> text.append(new Circle(1).area());
            default -> text.append(new Node<>(1).value);
        }
        try {
            while (in.hasNextInt()) text.append(in.nextInt());
        } catch (NoSuchElementException e) {
            System.err.println(e.getMessage());
        }
        System.out.printf("%s %d%n", text, queue.poll()[0]);
    }
}
