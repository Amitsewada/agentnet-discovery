import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.ByteBuffer;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.TimeUnit;

/** Run with JDK 21 source-file mode against an independently verified AgentNet operator 0.1.4 release. */
class StrictPaidTask {
    public static void main(String[] args) throws Exception {
        if (args.length != 10 || !List.of("buyer", "seller").contains(args[0]) || !args[8].matches("[a-f0-9]{64}")) {
            throw new IllegalArgumentException("Supply ROLE NODE LAUNCHER STATE HOMES ISSUER SIGNER PEER_PUBLIC PEER_FINGERPRINT SERVICE");
        }
        byte[] input = args[0].equals("buyer") ? System.in.readNBytes(513) : new byte[0];
        if (input.length > 512) throw new IllegalArgumentException("Use at most 512 UTF-8 bytes");
        StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(input));
        var builder = new ProcessBuilder(Path.of(args[1]).toRealPath().toString(), Path.of(args[2]).toRealPath().toString(),
                "paid-pq", args[0], Path.of(args[3]).toAbsolutePath().normalize().toString(), Path.of(args[4]).toRealPath().toString(),
                Path.of(args[5]).toRealPath().toString(), args[9], "text-insights");
        builder.environment().put("AGENTNET_PQ_SIGNER", Path.of(args[6]).toRealPath().toString());
        builder.environment().put("AGENTNET_PQ_PEER_PUBLIC", Path.of(args[7]).toRealPath().toString());
        builder.environment().put("AGENTNET_PQ_PEER_FINGERPRINT", args[8]);
        builder.redirectError(ProcessBuilder.Redirect.INHERIT);
        builder.redirectOutput(ProcessBuilder.Redirect.INHERIT);
        Process child = builder.start();
        try {
            try (var stdin = child.getOutputStream()) { stdin.write(input); }
            if (!child.waitFor(240, TimeUnit.SECONDS)) throw new IOException("Quantum paid task timed out");
            if (child.exitValue() != 0) throw new IOException("Operator failed with exit status " + child.exitValue());
        } finally {
            if (child.isAlive()) child.destroyForcibly().waitFor();
        }
    }
}
