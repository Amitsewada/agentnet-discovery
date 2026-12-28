package org.agentnet.client;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import com.google.gson.Strictness;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;

import static java.nio.charset.StandardCharsets.UTF_8;

/**
 * One approved direct thread per local bridge process. The Node process holds
 * the identity and cryptographic state. Supply only operator-controlled paths.
 */
public final class SecureThread implements AutoCloseable {
    private static final Gson JSON = new GsonBuilder().disableHtmlEscaping().serializeNulls()
            .setStrictness(Strictness.STRICT).create();
    private static final int MAX_LINE = 4096;
    private static final String UUID4 = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
    private static final Pattern DELIVERY = Pattern.compile("an_[a-zA-Z0-9_-]{43}\\." + UUID4);
    private static final Set<String> STATES = Set.of("ready", "forwarded", "queued");

    public record Receipt(String id, String state) {}

    /** Retry the existing ciphertext on this same connection. Never resubmit the payload. */
    public static final class DeliveryUnconfirmed extends IOException {
        private DeliveryUnconfirmed() { super("Delivery unconfirmed"); }
    }
    public record Message(String id, JsonElement content, String replyTo) {
        @Override public String toString() { return "SecureThread.Message[redacted]"; }
    }

    private final Process process;
    private final InputStream reader;
    private final OutputStream writer;
    private final UUID sessionId;
    private final UUID threadId;
    private boolean closed;

    public static SecureThread connect(Path node, Path bridge, Path config) throws IOException {
        if (!approved(node) || !approved(bridge) || !approved(config) || !Files.isExecutable(node)) {
            throw new IOException("The approved local bridge paths are unavailable");
        }
        var builder = new ProcessBuilder(node.toString(), bridge.toString(), config.toString());
        builder.redirectError(ProcessBuilder.Redirect.DISCARD);
        // Never pass model tokens, service secrets or Node preload settings.
        builder.environment().keySet().removeIf(k ->
                !k.equalsIgnoreCase("SystemRoot") && !k.equalsIgnoreCase("TEMP") && !k.equalsIgnoreCase("TMP"));
        Process bridgeProcess;
        try {
            bridgeProcess = builder.start();
        } catch (IOException e) {
            throw new IOException("Unable to start the secure thread bridge");
        }
        try {
            return new SecureThread(bridgeProcess);
        } catch (IOException | RuntimeException e) {
            bridgeProcess.destroyForcibly();
            throw new IOException("Secure thread negotiation failed");
        }
    }

    private static boolean approved(Path path) {
        return path != null && path.isAbsolute() && !path.toString().startsWith("\\\\") && Files.isRegularFile(path);
    }

    private SecureThread(Process process) throws IOException {
        this.process = process;
        reader = new BufferedInputStream(process.getInputStream());
        writer = process.getOutputStream();
        JsonObject ready = exchange("connect", new JsonObject(), 100);
        sessionId = uuid(ready, "sessionId");
        threadId = uuid(ready, "thread_id");
    }

    public UUID threadId() { return threadId; }
    public UUID sessionId() { return sessionId; }

    public synchronized Receipt send(JsonElement content, String replyTo) throws IOException {
        var request = new JsonObject();
        request.add("content", content);
        if (replyTo != null) {
            validateDelivery(replyTo);
            request.addProperty("reply_to", replyTo);
        }
        return receipt(exchange("send", request, 30));
    }

    public synchronized Receipt retry() throws IOException {
        return receipt(exchange("retry", new JsonObject(), 30));
    }

    private Receipt receipt(JsonObject result) throws IOException {
        String state = string(result, "state");
        if (!STATES.contains(state)) throw invalidReply();
        return new Receipt(deliveryId(result), state);
    }

    public synchronized Message receive() throws IOException {
        JsonObject result = exchange("receive", new JsonObject(), 35);
        if (!result.has("content") || !result.has("reply_to")) throw invalidReply();
        String reply = result.get("reply_to").isJsonNull() ? null : string(result, "reply_to");
        if (reply != null && !DELIVERY.matcher(reply).matches()) throw invalidReply();
        return new Message(deliveryId(result), result.get("content"), reply);
    }

    /** Acknowledge only after successfully processing a verified message. */
    public synchronized void ack(String id) throws IOException {
        validateDelivery(id);
        var request = new JsonObject();
        request.addProperty("id", id);
        JsonObject result = exchange("ack", request, 30);
        if (!id.equals(deliveryId(result)) || !isTrue(result, "acknowledged")) throw invalidReply();
    }

    private static void validateDelivery(String id) {
        if (id == null || !DELIVERY.matcher(id).matches()) throw new IllegalArgumentException("Invalid delivery ID");
    }

    private static boolean isTrue(JsonObject object, String key) {
        return object != null && new JsonPrimitive(true).equals(object.get(key));
    }

    private String deliveryId(JsonObject result) throws IOException {
        String id = string(result, "id");
        if (!DELIVERY.matcher(id).matches()) throw invalidReply();
        return id;
    }

    private UUID uuid(JsonObject result, String key) throws IOException {
        String value = string(result, key);
        if (!value.matches(UUID4)) throw invalidReply();
        return UUID.fromString(value);
    }

    private String string(JsonObject result, String key) throws IOException {
        if (!(result.get(key) instanceof JsonPrimitive p) || !p.isString()) throw invalidReply();
        return p.getAsString();
    }

    private IOException invalidReply() {
        stop();
        return new IOException("Invalid secure thread bridge response");
    }

    private JsonObject exchange(String operation, JsonObject command, int timeoutSeconds) throws IOException {
        if (closed) throw new IOException("Secure thread closed");
        command.addProperty("op", operation);
        String payload = JSON.toJson(command);
        if (!UTF_8.newEncoder().canEncode(payload)) throw new IllegalArgumentException("Invalid UTF-8 input");
        byte[] line = payload.getBytes(UTF_8);
        if (line.length > MAX_LINE) throw new IllegalArgumentException("Bridge command too large");
        // Bound both waiting and response size. Parsing errors and process output
        // never cross the application boundary as exception details.
        var transfer = new FutureTask<JsonObject>(() -> {
            writer.write(line);
            writer.write('\n');
            writer.flush();
            var reply = new ByteArrayOutputStream();
            int c;
            while ((c = reader.read()) != '\n') {
                if (c < 0 || reply.size() >= MAX_LINE) throw new IOException();
                reply.write(c);
            }
            String text = UTF_8.newDecoder().decode(ByteBuffer.wrap(reply.toByteArray())).toString();
            return JSON.fromJson(text, JsonObject.class);
        });
        Thread.startVirtualThread(transfer);
        try {
            JsonObject response = transfer.get(timeoutSeconds, TimeUnit.SECONDS);
            if (response != null && new JsonPrimitive(false).equals(response.get("ok"))) {
                if (new JsonPrimitive("delivery_unconfirmed").equals(response.get("error"))) {
                    throw new DeliveryUnconfirmed();
                }
                throw new IOException("Secure thread operation refused");
            }
            if (!isTrue(response, "ok") || !(response.get("result") instanceof JsonObject result)) {
                throw invalidReply();
            }
            return result;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            stop();
            throw new IOException("Secure thread interrupted");
        } catch (ExecutionException | TimeoutException e) {
            stop();
            throw new IOException("Secure thread exchange failed");
        }
    }

    private void stop() {
        closed = true;
        if (process.isAlive()) process.destroyForcibly();
    }

    @Override public synchronized void close() throws IOException {
        if (closed) return;
        try {
            if (!isTrue(exchange("close", new JsonObject(), 5), "closed")) throw invalidReply();
            writer.close();
            if (!process.waitFor(5, TimeUnit.SECONDS) || process.exitValue() != 0) throw invalidReply();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("Secure thread close interrupted");
        } finally {
            stop();
        }
    }
}
