package org.agentnet.client;

import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.file.Path;

/** Disposable responder used by the cross-language trial. */
public final class SecureTrial {
    private static void require(boolean value) {
        if (!value) throw new IllegalStateException();
    }

    public static void main(String[] args) {
        try (var client = SecureThread.connect(Path.of(args[0]), Path.of(args[1]), Path.of(args[2]))) {
            var inbound = client.receive();
            var expected = new JsonObject();
            expected.addProperty("question", "hello");
            require(inbound.replyTo() == null && expected.equals(inbound.content()));
            require(!inbound.toString().contains("hello"));
            require(client.receive().equals(inbound));
            try {
                client.ack("invalid");
                throw new IllegalStateException();
            } catch (IllegalArgumentException expectedFailure) {
                // No delivery was acknowledged by this invalid command.
            }
            try {
                client.ack(inbound.id().substring(0, 47) + java.util.UUID.randomUUID());
                throw new IllegalStateException();
            } catch (IOException expectedFailure) {
                require(client.receive().equals(inbound));
            }
            try {
                client.send(new com.google.gson.JsonPrimitive("x".repeat(1025)), inbound.id());
                throw new IllegalStateException();
            } catch (IOException expectedFailure) {
                require(!(expectedFailure instanceof SecureThread.DeliveryUnconfirmed));
            }
            client.ack(inbound.id());
            var response = new JsonObject();
            response.addProperty("answer", "world");
            var receipt = client.send(response, inbound.id());
            require((receipt.state().equals("ready") || receipt.state().equals("forwarded")) && !receipt.id().equals(inbound.id()));
        } catch (IOException | RuntimeException e) {
            System.err.println("Secure Java trial stopped");
            System.exit(1);
        }
    }
}
