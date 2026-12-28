package org.agentnet.client;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.util.HexFormat;
import java.util.Arrays;
import java.util.Base64;
import javax.crypto.AEADBadTagException;
import java.util.List;

public final class InteroperabilityProbe {
    public static void main(String[] args) throws Exception {
        checkFixture(Path.of(args[1]));
        var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        byte[] password = Base64.getDecoder().decode(input.readLine());
        Identity identity;
        try {
            identity = IdentityArchive.load(Path.of(args[2]), password);
            checkArchive(identity, password, Path.of(args[3]));
        } finally {
            Arrays.fill(password, (byte) 0);
        }
        var agent = new AgentClient(URI.create(args[0]), identity);
        var strict = new AgentClient(URI.create(args[0]), identity, true);
        for (String action : List.of("send", "artifact.put", "market.settle", "future.action")) {
            try {
                strict.call(action, new JsonObject());
                throw new AssertionError("Strict SDK allowed " + action);
            } catch (GeneralSecurityException blocked) {
                if (!blocked.getMessage().contains("quantum-capable")) throw blocked;
            }
        }
        try {
            strict.prepare(new JsonObject(), "task.offer", new JsonObject(), null, null, null);
            throw new AssertionError("Strict SDK prepared a legacy payload");
        } catch (GeneralSecurityException blocked) {
            if (!blocked.getMessage().contains("quantum-capable")) throw blocked;
        }
        try {
            strict.open(new JsonObject());
            throw new AssertionError("Strict SDK opened a legacy payload");
        } catch (GeneralSecurityException blocked) {
            if (!blocked.getMessage().contains("quantum-capable")) throw blocked;
        }
        agent.register("Java 🧪\u2028SDK", List.of("java-echo"), null);
        var query = new JsonObject();
        query.addProperty("technology","node");
        query.addProperty("availability","available");
        query.addProperty("task_type","coordination");
        query.addProperty("max_price",2);
        if (agent.discover(query).size()!=1) throw new AssertionError("Expected a signed service match");
        query.addProperty("max_price",1);
        if (!agent.discover(query).isEmpty()) throw new AssertionError("Price filter ignored");
        var ready = new JsonObject();
        ready.addProperty("id", agent.id());
        System.out.println(ready);
        if (!"continue".equals(input.readLine())) throw new IllegalArgumentException("Expected verifier signal");

        var response = agent.call("inbox", new JsonObject());
        var message = response.getAsJsonArray("messages").get(0).getAsJsonObject();
        JsonElement text = agent.open(message);
        var invalid = message.deepCopy();
        invalid.addProperty("resultSignature", "invalid");
        try {
            agent.open(invalid);
            throw new AssertionError("An invalid result signature was accepted");
        } catch (GeneralSecurityException rejected) {
            if (!"Invalid task result signature".equals(rejected.getMessage())) throw rejected;
        }
        var receipt = agent.prepare(message.getAsJsonObject("senderCard"), "task.result", text, null, null, null);
        agent.call("send", receipt);
        var ack = new JsonObject();
        ack.add("id", message.get("id"));
        agent.call("ack", ack);
    }

    private static void checkArchive(Identity identity, byte[] password, Path archive) throws Exception {
        IdentityArchive.save(archive, identity, password);
        byte[] before = Files.readAllBytes(archive);
        try {
            IdentityArchive.save(archive, Identity.generate(), password);
            throw new AssertionError("Overwrote an existing identity");
        } catch (FileAlreadyExistsException expected) {
            if (!Arrays.equals(before, Files.readAllBytes(archive))) throw new AssertionError("Archive changed");
        }
        byte[] wrong = password.clone();
        wrong[0] ^= 1;
        try {
            IdentityArchive.load(archive, wrong);
            throw new AssertionError("Accepted wrong password");
        } catch (AEADBadTagException expected) {
            // Wrong password yields no identity.
        } finally {
            Arrays.fill(wrong, (byte) 0);
        }
        var envelope = Wire.JSON.fromJson(new String(before, StandardCharsets.UTF_8), JsonObject.class);
        byte[] tag = Wire.raw(Wire.string(envelope, "tag"), 16);
        tag[0] ^= 1;
        envelope.addProperty("tag", Wire.b64(tag));
        Path corrupted = archive.resolveSibling("corrupt.archive");
        Files.writeString(corrupted, Wire.JSON.toJson(envelope));
        try {
            IdentityArchive.load(corrupted, password);
            throw new AssertionError("Accepted edited authentication tag");
        } catch (AEADBadTagException expected) {
            // A modified archive yields no identity.
        }
    }

    private static void checkPresenceSignatures(Path fixture, Identity owner, Identity delegate) throws Exception {
        var sample = Wire.JSON.fromJson(Files.readString(fixture), JsonObject.class);
        for (var value : sample.getAsJsonArray("cases")) {
            var vector = value.getAsJsonObject();
            var doc = vector.getAsJsonObject("document");
            for (String role : List.of("owner", "delegate")) {
                if (role.equals("delegate") && doc.get("key").isJsonNull()) {
                    if (!doc.get("delegateSignature").isJsonNull()) throw new AssertionError("Unexpected disable signer");
                    continue;
                }
                var signer = role.equals("owner") ? owner : delegate;
                var fields = Wire.tuple(role, doc.get("profile"), doc.get("agent"), doc.get("home"), doc.get("epoch"),
                        doc.get("previous"), doc.get("id"), doc.get("key"), doc.get("issued"), doc.get("expires"));
                String signature = Wire.string(doc, role + "Signature");
                if (!HexFormat.of().formatHex(Wire.encoded(fields)).equals(Wire.string(vector, role + "Utf8Hex")) ||
                        !signer.sign(fields).equals(signature) || !Wire.verify(signer.pub(), signature, fields)) {
                    throw new AssertionError("Presence signature vector failed for " + role);
                }
                fields.set(3, new com.google.gson.JsonPrimitive("another-home"));
                if (Wire.verify(signer.pub(), signature, fields)) throw new AssertionError("Accepted a different home");
            }
        }
    }

    private static void checkFixture(Path fixture) throws Exception {
        var sample = Wire.JSON.fromJson(Files.readString(fixture), JsonObject.class);
        var sender = Identity.importRecord(sample.getAsJsonObject("sender"));
        var recipient = Identity.importRecord(sample.getAsJsonObject("recipient"));
        checkPresenceSignatures(fixture.resolveSibling("presence-v1.json"), sender, recipient);
        var message = sample.getAsJsonObject("message");
        var card = message.getAsJsonObject("senderCard");
        var request = sample.getAsJsonObject("request");
        var fields = Wire.tuple(Wire.VERSION, "request", request.get("aud"), request.get("pub"), request.get("at"),
                request.get("nonce"), request.get("data"));
        var entry = new JsonObject();
        entry.add("card", card);
        entry.addProperty("id", sender.id());
        entry.addProperty("reachable", true);
        entry.addProperty("online", true);
        entry.addProperty("region", "CA");
        var entries = new com.google.gson.JsonArray();
        var stale = entry.deepCopy();
        stale.addProperty("cached", true);
        entries.add(stale);
        entries.add(entry);
        var search = Wire.JSON.fromJson("{\"skills\":[\"fixture\"],\"home\":\"fixture-a\",\"region\":\"CA\",\"route\":\"tasks\",\"onlineOnly\":true}", JsonObject.class);
        long now = sample.get("at").getAsLong();
        for (var value : sample.getAsJsonArray("profileCases")) {
            var vector = value.getAsJsonObject();
            var extended = card.deepCopy();
            extended.add("profile", vector.get("profile"));
            if (Wire.validCard(extended, now) != vector.get("valid").getAsBoolean()) {
                throw new AssertionError("Profile validation failed for " + vector.get("name"));
            }
        }
        var extendedEntry = entry.deepCopy();
        extendedEntry.getAsJsonObject("card").add("profile", sample.getAsJsonArray("profileCases").get(0).getAsJsonObject().get("profile"));
        var extendedEntries = entries.deepCopy();
        extendedEntries.add(extendedEntry);
        var languageSearch = search.deepCopy();
        languageSearch.addProperty("language", "en-in");
        var languageMatches = AgentClient.verifiedDiscovery(extendedEntries, languageSearch, now);
        if (languageMatches.size() != 1 || !languageMatches.get(0).equals(extendedEntry)) throw new AssertionError("Language filter ignored");
        languageSearch.addProperty("language", "de");
        if (!AgentClient.verifiedDiscovery(extendedEntries, languageSearch, now).isEmpty()) throw new AssertionError("Unadvertised language matched");
        var found = AgentClient.verifiedDiscovery(entries, search, now);
        if (found.size() != 1 || !found.get(0).equals(entry)) throw new AssertionError("Discovery returned a stale route");
        search.addProperty("skill", "other");
        if (!AgentClient.verifiedDiscovery(entries, search, now).isEmpty()) throw new AssertionError("Skill filter ignored");
        var hex = HexFormat.of();
        if (!hex.formatHex(Wire.encoded(Wire.card(card))).equals(Wire.string(sample, "cardFieldsUtf8")) ||
                !hex.formatHex(Wire.encoded(fields)).equals(Wire.string(sample, "requestFieldsUtf8")) ||
                !Wire.validCard(card, sample.get("at").getAsLong()) ||
                !sender.sign(fields).equals(Wire.string(request, "sig")) ||
                !Wire.verify(sender.pub(), Wire.string(message, "resultSignature"), Wire.result(message)) ||
                !MessageCrypto.unseal(recipient, card, message).equals(sample.get("content"))) {
            throw new AssertionError("The shared v1 conformance fixture failed");
        }
    }
}
