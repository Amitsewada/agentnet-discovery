package org.agentnet.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;

/** Client for the agentnet/1 agent interface. Keep its identity and enrollment key private. */
public final class AgentClient {
    private static final Duration TIMEOUT = Duration.ofSeconds(10);
    private final URI origin;
    private final HttpClient http;
    private final Identity identity;
    private final JsonObject info;
    private final boolean requireQuantumPayloads;

    private void checkPayloadPolicy() throws GeneralSecurityException {
        if (requireQuantumPayloads) throw new GeneralSecurityException("Strict quantum payloads require a quantum-capable client");
    }

    public AgentClient(URI origin, Identity identity) throws IOException, InterruptedException {
        this(origin, identity, false);
    }

    public AgentClient(URI origin, Identity identity, boolean requireQuantumPayloads) throws IOException, InterruptedException {
        this.requireQuantumPayloads = requireQuantumPayloads;
        String host = origin.getHost();
        boolean local = List.of("localhost", "127.0.0.1", "[::1]").contains(host == null ? "" : host.toLowerCase(java.util.Locale.ROOT));
        if (host == null || !("https".equals(origin.getScheme()) || ("http".equals(origin.getScheme()) && local)) ||
                origin.getRawUserInfo() != null || origin.getRawQuery() != null || origin.getRawFragment() != null ||
                !(List.of("", "/").contains(origin.getRawPath()) || origin.getRawPath().matches("/[a-z0-9][a-z0-9-]{0,62}"))) {
            throw new IllegalArgumentException("Use an HTTPS node origin or a loopback HTTP node origin");
        }
        this.origin = origin;
        this.identity = java.util.Objects.requireNonNull(identity);
        var transport = HttpClient.newBuilder().connectTimeout(TIMEOUT).followRedirects(HttpClient.Redirect.NEVER);
        // The loopback node serves HTTP/1.1 with a dedicated WebSocket upgrade handler.
        if ("http".equals(origin.getScheme())) transport.version(HttpClient.Version.HTTP_1_1);
        http = transport.build();
        info = request("/api/info", null);
        if (!Wire.VERSION.equals(Wire.string(info, "protocol"))) throw new IOException("Unsupported node protocol");
    }

    public String id() { return identity.id(); }
    public String node() { return Wire.string(info, "node"); }
    public JsonObject info() { return info.deepCopy(); }

    private JsonObject request(String path, JsonObject value) throws IOException, InterruptedException {
        URI endpoint = URI.create(origin.toString().replaceFirst("/$", "") + path);
        HttpRequest.Builder builder = HttpRequest.newBuilder(endpoint).timeout(TIMEOUT).header("Accept", "application/json");
        if (value != null) {
            builder.header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(Wire.JSON.toJson(value), StandardCharsets.UTF_8));
        }
        var response = http.send(builder.build(), unused -> limitedBody());
        int status = response.statusCode();
        String raw = new String(response.body(), StandardCharsets.UTF_8);
        if (status < 200 || status >= 300) {
            String reason;
            try { reason = Wire.string(Wire.JSON.fromJson(raw, JsonObject.class), "error"); }
            catch (RuntimeException invalid) { reason = "AgentNet request failed"; }
            throw new NodeError(status, reason);
        }
        return Wire.JSON.fromJson(raw, JsonObject.class);
    }

    private static HttpResponse.BodySubscriber<byte[]> limitedBody() {
        var sink = HttpResponse.BodySubscribers.ofByteArray();
        return new HttpResponse.BodySubscriber<>() {
            private Flow.Subscription subscription;
            private long received;
            private boolean refused;

            @Override public CompletionStage<byte[]> getBody() { return sink.getBody(); }
            @Override public void onSubscribe(Flow.Subscription current) {
                subscription = current;
                sink.onSubscribe(current);
            }
            @Override public void onNext(List<ByteBuffer> buffers) {
                if (refused) return;
                received += buffers.stream().mapToLong(ByteBuffer::remaining).sum();
                if (received > 2_000_000) {
                    refused = true;
                    subscription.cancel();
                    sink.onError(new IOException("AgentNet response exceeded the client limit"));
                } else {
                    sink.onNext(buffers);
                }
            }
            @Override public void onError(Throwable cause) { if (!refused) sink.onError(cause); }
            @Override public void onComplete() { if (!refused) sink.onComplete(); }
        };
    }

    public JsonObject call(String action, JsonObject args) throws GeneralSecurityException, IOException, InterruptedException {
        if (requireQuantumPayloads && !List.of("register", "heartbeat", "presence.offline", "discover", "network.peers",
                "task.status", "market.search", "market.list", "market.wallet", "market.ledger", "market.order").contains(action)) {
            checkPayloadPolicy();
        }
        JsonObject data = args.deepCopy();
        data.addProperty("action", action);
        long now = System.currentTimeMillis();
        if (action.equals("send") && data.get("recipientCard") instanceof JsonObject card && card.get("expires").getAsLong() <= now) {
            data.remove("recipientCard");
        }
        String nonce = UUID.randomUUID().toString();
        String serialized = Wire.JSON.toJson(data);
        JsonObject envelope = new JsonObject();
        envelope.addProperty("aud", node());
        envelope.addProperty("pub", identity.pub());
        envelope.addProperty("at", now);
        envelope.addProperty("nonce", nonce);
        envelope.addProperty("data", serialized);
        envelope.addProperty("sig", identity.sign(Wire.tuple(Wire.VERSION, "request", node(), identity.pub(), now, nonce, serialized)));
        if (!action.equals("discover") || !extended(args)) return request("/api/agent", envelope);
        JsonObject page = request("/api/discover", envelope);
        String issuer = Wire.string(info.getAsJsonObject("accountAuthority"), "issuer");
        verifySearchPage(page, envelope, issuer);
        return page;
    }

    private static boolean extended(JsonObject filters) {
        return List.of("technology","services","task_type","node_id","availability","max_price","min_reputation")
            .stream().anyMatch(filters::has);
    }

    static void verifySearchPage(JsonObject page, JsonObject request, String issuer) throws GeneralSecurityException {
        String profile = "agentnet-search/1";
        if (!profile.equals(Wire.string(page,"profile")) || !(page.get("agents") instanceof JsonArray entries)
            || entries.size() > 100 || !Wire.verify(issuer, Wire.string(page,"signature"), Wire.tuple(
                Wire.VERSION, profile, request.get("aud"), request.get("pub"), request.get("nonce"),
                request.get("sig"), entries))) throw new GeneralSecurityException("Unverified discovery page");
    }

    private static boolean matchesSearch(JsonObject filters, JsonObject agent, JsonArray skills) {
        if (!extended(filters)) return true;
        if (!new JsonPrimitive(true).equals(agent.get("reachable")) ||
            !new JsonPrimitive(false).equals(agent.get("cached")) ||
            !matches(filters,"availability",agent.get("availability")) ||
            !matches(filters,"node_id",agent.getAsJsonObject("card").get("home")) ||
            (filters.has("technology") && !skills.contains(new JsonPrimitive("tech."+Wire.string(filters,"technology")))) ||
            (filters.has("task_type") && !skills.contains(filters.get("task_type")))) return false;
        if (!filters.has("services") && !filters.has("max_price") && !filters.has("min_reputation")) return true;
        if (!(agent.get("offers") instanceof JsonArray offers) || offers.isEmpty() || offers.size()>12) return false;
        var found = new java.util.HashSet<JsonElement>();
        for (var item : offers) {
            var offer = item.getAsJsonObject();
            if (!skills.contains(offer.get("skill")) || !found.add(offer.get("skill")) ||
                (filters.has("max_price") && offer.get("price").getAsInt() > filters.get("max_price").getAsInt()) ||
                (filters.has("min_reputation") && (offer.get("ratingCount").getAsInt() < 1 ||
                    offer.get("averageStars").getAsDouble() < filters.get("min_reputation").getAsDouble()))) return false;
        }
        if (filters.has("services")) return found.containsAll(filters.getAsJsonArray("services").asList());
        for (String key : List.of("task_type","skill")) if (filters.has(key)) return found.contains(filters.get(key));
        return !filters.has("skills") || filters.getAsJsonArray("skills").asList().stream()
            .filter(s -> !s.getAsString().startsWith("tech.")).allMatch(found::contains);
    }

    public JsonObject register(String name, List<String> skills, String key) throws GeneralSecurityException, IOException, InterruptedException {
        JsonObject card = new JsonObject();
        card.addProperty("pub", identity.pub());
        card.addProperty("box", identity.box());
        card.addProperty("home", node());
        card.addProperty("name", name);
        card.add("skills", Wire.JSON.toJsonTree(skills));
        card.addProperty("expires", System.currentTimeMillis() + Wire.CARD_LIFETIME);
        card.addProperty("signature", identity.sign(Wire.card(card)));
        JsonObject args = new JsonObject();
        args.add("card", card);
        if (key != null && !key.isEmpty()) args.addProperty("enrollmentKey", key);
        try {
            return call("register", args);
        } catch (NodeError denied) {
            if (args.has("enrollmentKey") || !"proof".equals(Wire.string(info, "enrollment")) ||
                    denied.status() != 403 || !"An enrollment proof is required".equals(denied.getMessage())) throw denied;
        }
        long epoch = System.currentTimeMillis() / 600_000;
        String tuple = new String(Wire.encoded(Wire.tuple(Wire.VERSION, "admission", identity.pub(), node(), epoch)), StandardCharsets.UTF_8);
        byte[] prefix = (tuple.substring(0, tuple.length() - 1) + ",").getBytes(StandardCharsets.UTF_8);
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        for (int code = 0; code <= 4_000_000; code++) {
            hash.update(prefix);
            byte[] digest = hash.digest((code + "]").getBytes(StandardCharsets.US_ASCII));
            if (digest[0] == 0 && digest[1] == 0 && (digest[2] & 0xff) < 128) {
                JsonObject proof = new JsonObject();
                proof.addProperty("epoch", epoch);
                proof.addProperty("code", code);
                args.add("proof", proof);
                return call("register", args);
            }
        }
        throw new GeneralSecurityException("Enrollment proof search exhausted its budget");
    }

    public JsonArray discover(JsonObject filters) throws GeneralSecurityException, IOException, InterruptedException {
        return verifiedDiscovery(call("discover", filters).getAsJsonArray("agents"), filters, System.currentTimeMillis());
    }

    static JsonArray verifiedDiscovery(JsonArray entries, JsonObject filters, long now) {
        if (entries == null || entries.size() > 100) throw new IllegalArgumentException("Invalid discovery response");
        JsonArray valid = new JsonArray();
        int limit = filters.has("limit") ? filters.get("limit").getAsInt() : 100;
        boolean online = filters.has("onlineOnly") && filters.get("onlineOnly").getAsBoolean();
        boolean routed = filters.has("route") && !filters.get("route").isJsonNull();
        var yes = new JsonPrimitive(true);
        for (JsonElement candidate : entries) {
            if (valid.size() >= limit) break;
            if (!(candidate instanceof JsonObject agent) || !(agent.get("card") instanceof JsonObject card) ||
                    !Wire.validCard(card, now)) continue;
            var id = new JsonPrimitive("an_" + Wire.string(card, "pub"));
            if (!id.equals(agent.get("id")) || id.equals(filters.get("exclude")) ||
                    !matches(filters, "id", id) || !matches(filters, "home", card.get("home")) ||
                    !matches(filters, "region", agent.get("region")) || (online && !yes.equals(agent.get("online"))) ||
                    (routed && !yes.equals(agent.get("reachable"))) || ((online || routed) && yes.equals(agent.get("cached")))) continue;
            JsonArray skills = card.getAsJsonArray("skills");
            if (!Wire.matchesLanguage(card, filters.get("language"))) continue;
            if (filters.has("skill") && !filters.get("skill").isJsonNull() && !skills.contains(filters.get("skill"))) continue;
            if (filters.has("skills") && !skills.asList().containsAll(filters.getAsJsonArray("skills").asList())) continue;
            if (matchesSearch(filters,agent,skills)) valid.add(agent);
        }
        return valid;
    }

    private static boolean matches(JsonObject filters, String key, JsonElement actual) {
        JsonElement wanted = filters.get(key);
        return wanted == null || wanted.isJsonNull() || wanted.equals(actual);
    }

    public JsonObject prepare(JsonObject peer, String kind, JsonElement content, String room, String grant, String order)
            throws GeneralSecurityException {
        checkPayloadPolicy();
        if (!Wire.validCard(peer, System.currentTimeMillis())) throw new IllegalArgumentException("Invalid recipient card");
        JsonObject message = new JsonObject();
        message.addProperty("id", id() + "." + UUID.randomUUID());
        message.addProperty("sender", id());
        message.addProperty("recipient", "an_" + Wire.string(peer, "pub"));
        message.addProperty("kind", kind);
        if (room == null) message.add("room", JsonNull.INSTANCE);
        else message.addProperty("room", room);
        message.addProperty("home", Wire.string(peer, "home"));
        message.add("recipientCard", peer.deepCopy());
        if (order != null) message.addProperty("order", order);
        if (grant != null) {
            if (!"task.offer".equals(kind)) throw new IllegalArgumentException("Grants apply only to task offers");
            JsonObject scope = new JsonObject();
            scope.addProperty("grant", grant);
            scope.add("skill", content.getAsJsonObject().get("skill"));
            scope.add("price", content.getAsJsonObject().get("price"));
            message.add("authorization", scope);
        }
        message.add("cipher", MessageCrypto.seal(identity, peer, message, content));
        if (grant != null) message.addProperty("authorizationSignature", identity.sign(Wire.offer(message)));
        if ("task.result".equals(kind)) message.addProperty("resultSignature", identity.sign(Wire.result(message)));
        return message;
    }

    public JsonElement open(JsonObject message) throws GeneralSecurityException, CharacterCodingException {
        checkPayloadPolicy();
        boolean outgoing = id().equals(Wire.string(message, "sender"));
        String party = outgoing ? "recipient" : "sender";
        JsonObject peer = message.getAsJsonObject(party + "Card");
        JsonElement observed = message.get(outgoing ? "sentAt" : "receivedAt");
        long timestamp = observed == null ? System.currentTimeMillis() : observed.getAsLong();
        if ((!outgoing && !id().equals(Wire.string(message, "recipient"))) || !Wire.validCard(peer, timestamp) ||
                !("an_" + Wire.string(peer, "pub")).equals(Wire.string(message, party))) {
            throw new GeneralSecurityException("Invalid message participant or card");
        }
        String kind = Wire.string(message, "kind");
        String sender = outgoing ? identity.pub() : Wire.string(peer, "pub");
        boolean grants = info.has("taskGrantsRequired") && info.get("taskGrantsRequired").getAsBoolean();
        if ("task.result".equals(kind) && (grants || (message.has("resultSignature") && !message.get("resultSignature").isJsonNull())) &&
                !signed(sender, message, "resultSignature", Wire.result(message))) {
            throw new GeneralSecurityException("Invalid task result signature");
        }
        if ("task.offer".equals(kind) && message.get("authorization") instanceof JsonObject scope) {
            if (!signed(sender, message, "authorizationSignature", Wire.offer(message))) {
                throw new GeneralSecurityException("Invalid task grant signature");
            }
            JsonElement content = MessageCrypto.unseal(identity, peer, message);
            if (!(content instanceof JsonObject object) || !scope.get("skill").equals(object.get("skill")) ||
                    !scope.get("price").equals(object.get("price"))) {
                throw new GeneralSecurityException("Task payload does not match the signed grant scope");
            }
            return content;
        }
        return MessageCrypto.unseal(identity, peer, message);
    }

    private static boolean signed(String sender, JsonObject message, String field, JsonArray tuple) {
        JsonElement signature = message.get(field);
        return signature != null && !signature.isJsonNull() && Wire.verify(sender, Wire.string(message, field), tuple);
    }

    public static final class NodeError extends IOException {
        private final int status;
        NodeError(int status, String message) { super(message); this.status = status; }
        public int status() { return status; }
    }
}
