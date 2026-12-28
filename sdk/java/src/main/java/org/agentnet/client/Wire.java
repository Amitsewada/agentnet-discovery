package org.agentnet.client;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import com.google.gson.Strictness;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import java.util.HexFormat;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

final class Wire {
    static final String VERSION = "agentnet/1";
    static final long CARD_LIFETIME = 86_400_000;
    private static final Pattern LANGUAGE_TAG = Pattern.compile("[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}");
    static final Gson JSON = new GsonBuilder().disableHtmlEscaping().serializeNulls().setStrictness(Strictness.STRICT).create();

    private Wire() {}

    static String b64(byte[] bytes) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    static byte[] raw(String value, int length) {
        byte[] decoded = Base64.getUrlDecoder().decode(value);
        if (!b64(decoded).equals(value) || (length >= 0 && decoded.length != length)) {
            throw new IllegalArgumentException("Invalid base64url value");
        }
        return decoded;
    }

    static byte[] withPrefix(String prefix, byte[] bytes) {
        byte[] header = HexFormat.of().parseHex(prefix);
        byte[] result = new byte[header.length + bytes.length];
        System.arraycopy(header, 0, result, 0, header.length);
        System.arraycopy(bytes, 0, result, header.length, bytes.length);
        return result;
    }

    static PublicKey publicKey(String algorithm, String encoded) throws GeneralSecurityException {
        String prefix = algorithm.equals("Ed25519") ? "302a300506032b6570032100" : "302a300506032b656e032100";
        return KeyFactory.getInstance(algorithm).generatePublic(new X509EncodedKeySpec(withPrefix(prefix, raw(encoded, 32))));
    }

    static JsonArray tuple(Object... fields) {
        JsonArray values = new JsonArray();
        for (Object field : fields) {
            if (field == null) values.add(JsonNull.INSTANCE);
            else if (field instanceof JsonElement json) values.add(json);
            else if (field instanceof String value) values.add(value);
            else if (field instanceof Number value) values.add(value);
            else if (field instanceof Boolean value) values.add(value);
            else throw new IllegalArgumentException("Unsupported tuple field");
        }
        return values;
    }

    // Only cryptographic tuples need exact JSON.stringify bytes. Application JSON is carried as a signed string.
    static byte[] encoded(JsonArray fields) {
        StringBuilder output = new StringBuilder();
        append(output, fields);
        return output.toString().getBytes(StandardCharsets.UTF_8);
    }

    private static void append(StringBuilder output, JsonElement value) {
        if (value.isJsonArray()) {
            output.append('[');
            boolean first = true;
            for (JsonElement entry : value.getAsJsonArray()) {
                if (!first) output.append(',');
                first = false;
                append(output, entry);
            }
            output.append(']');
        } else if (value instanceof JsonPrimitive primitive && primitive.isString()) {
            quoted(output, primitive.getAsString());
        } else if (value.isJsonNull() || value.isJsonPrimitive()) {
            output.append(value);
        } else {
            // Discovery pages use the received property order and number spelling.
            output.append('{');
            boolean first = true;
            for (var member : value.getAsJsonObject().entrySet()) {
                if (!first) output.append(',');
                first = false;
                quoted(output, member.getKey());
                output.append(':');
                append(output, member.getValue());
            }
            output.append('}');
        }
    }

    private static void quoted(StringBuilder output, String value) {
        output.append('"');
        for (int index = 0; index < value.length(); index++) {
            char current = value.charAt(index);
            switch (current) {
                case '\\', '"' -> output.append('\\').append(current);
                case '\b' -> output.append("\\b");
                case '\f' -> output.append("\\f");
                case '\n' -> output.append("\\n");
                case '\r' -> output.append("\\r");
                case '\t' -> output.append("\\t");
                default -> {
                    if (Character.isHighSurrogate(current) && index + 1 < value.length() &&
                            Character.isLowSurrogate(value.charAt(index + 1))) {
                        output.append(current).append(value.charAt(++index));
                    } else if (current < 32 || Character.isSurrogate(current)) {
                        output.append("\\u").append(HexFormat.of().toHexDigits(current));
                    } else {
                        output.append(current);
                    }
                }
            }
        }
        output.append('"');
    }

    static String string(JsonObject object, String name) {
        JsonElement value = object.get(name);
        if (!(value instanceof JsonPrimitive primitive) || !primitive.isString()) {
            throw new IllegalArgumentException("Missing string field " + name);
        }
        return primitive.getAsString();
    }

    static boolean verify(String pub, String signature, JsonArray fields) {
        try {
            Signature check = Signature.getInstance("Ed25519");
            check.initVerify(publicKey("Ed25519", pub));
            check.update(encoded(fields));
            return check.verify(raw(signature, 64));
        } catch (GeneralSecurityException | IllegalArgumentException invalid) {
            return false;
        }
    }

    static JsonArray card(JsonObject value) {
        return tuple(VERSION, "card", string(value, "pub"), string(value, "box"), string(value, "home"),
                string(value, "name"), value.getAsJsonArray("skills"), value.get("expires"));
    }

    static boolean validCard(JsonObject value, long now) {
        try {
            raw(string(value, "box"), 32);
            String name = string(value, "name");
            long expires = value.get("expires").getAsBigDecimal().longValueExact();
            JsonArray skills = value.getAsJsonArray("skills");
            if (name.isBlank() || name.length() > 60 || !isSlug(string(value, "home")) ||
                    !value.getAsJsonPrimitive("expires").isNumber() || expires <= now || expires > now + CARD_LIFETIME + 60_000 ||
                    skills.size() > 12) return false;
            for (JsonElement skill : skills) {
                if (!(skill instanceof JsonPrimitive primitive) || !primitive.isString() || !isSlug(primitive.getAsString())) return false;
            }
            return verify(string(value, "pub"), string(value, "signature"), card(value)) &&
                    (!value.has("profile") || validProfile(value));
        } catch (RuntimeException invalid) {
            return false;
        }
    }

    private static boolean validProfile(JsonObject card) {
        if (!(card.get("profile") instanceof JsonObject profile) ||
                !Set.of("description", "languages", "signature").containsAll(profile.keySet()) ||
                (!profile.has("description") && !profile.has("languages"))) return false;
        String description = null;
        if (profile.has("description")) {
            description = string(profile, "description");
            if (description.length() > 240 || description.chars().anyMatch(c -> c < 32 || c == 127) ||
                    description.chars().allMatch(c -> Character.isSpaceChar(c) || c == 0xfeff)) return false;
        }
        JsonArray languages = new JsonArray();
        if (profile.has("languages")) {
            languages = profile.getAsJsonArray("languages");
            if (languages.isEmpty() || languages.size() > 8) return false;
            var seen = new HashSet<String>();
            for (JsonElement language : languages) {
                if (!(language instanceof JsonPrimitive tag) || !tag.isString() ||
                        !LANGUAGE_TAG.matcher(tag.getAsString()).matches() ||
                        !seen.add(tag.getAsString().toLowerCase(Locale.ROOT))) return false;
            }
        }
        return verify(string(card, "pub"), string(profile, "signature"),
                tuple(VERSION, "agent-profile/1", string(card, "signature"), description, languages));
    }

    static boolean matchesLanguage(JsonObject card, JsonElement language) {
        if (language == null || language.isJsonNull()) return true;
        if (!(language instanceof JsonPrimitive tag) || !tag.isString() || !LANGUAGE_TAG.matcher(tag.getAsString()).matches() ||
                !(card.get("profile") instanceof JsonObject profile) ||
                !(profile.get("languages") instanceof JsonArray tags)) return false;
        return tags.asList().stream().anyMatch(item -> tag.getAsString().equalsIgnoreCase(item.getAsString()));
    }

    static boolean isSlug(String value) {
        return value.matches("[a-z0-9][a-z0-9._-]{0,39}");
    }

    static JsonArray offer(JsonObject message) {
        JsonObject scope = message.getAsJsonObject("authorization");
        JsonObject cipher = message.getAsJsonObject("cipher");
        return tuple(VERSION, "authorized-task-offer/1", message.get("id"), message.get("sender"), message.get("recipient"),
                message.get("room"), scope.get("grant"), scope.get("skill"), scope.get("price"), cipher.get("iv"), cipher.get("data"));
    }

    static JsonArray result(JsonObject message) {
        JsonObject cipher = message.getAsJsonObject("cipher");
        return tuple(VERSION, "signed-task-result/1", message.get("id"), message.get("sender"), message.get("recipient"),
                message.get("room"), message.get("order"), cipher.get("iv"), cipher.get("data"));
    }
}
