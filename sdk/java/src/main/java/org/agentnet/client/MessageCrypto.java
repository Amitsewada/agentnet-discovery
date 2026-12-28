package org.agentnet.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

final class MessageCrypto {
    private static final SecureRandom RANDOM = new SecureRandom();

    private MessageCrypto() {}

    private static Cipher cipher(int mode, Identity identity, JsonObject peer, byte[] iv, JsonObject message)
            throws GeneralSecurityException {
        JsonArray tuple = Wire.tuple(Wire.VERSION, message.get("id"), message.get("sender"), message.get("recipient"),
                message.get("kind"), message.get("room"));
        if (message.has("order") && !message.get("order").isJsonNull()) tuple.add(message.get("order"));
        if (message.get("authorization") instanceof JsonObject scope) {
            tuple.add(Wire.tuple(scope.get("grant"), scope.get("skill"), scope.get("price")));
        }
        if (message.has("thread_id") && !message.get("thread_id").isJsonNull()) {
            tuple.add(Wire.tuple("thread/1", message.get("thread_id"), message.get("reply_to")));
        }
        byte[] info = Wire.encoded(tuple);
        Mac hmac = Mac.getInstance("HmacSHA256");
        hmac.init(new SecretKeySpec(iv, "HmacSHA256"));
        byte[] prk = hmac.doFinal(identity.shared(Wire.string(peer, "box")));
        hmac.init(new SecretKeySpec(prk, "HmacSHA256"));
        hmac.update(info);
        hmac.update((byte) 1);
        byte[] key = hmac.doFinal();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(mode, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
        cipher.updateAAD(info);
        return cipher;
    }

    static JsonObject seal(Identity identity, JsonObject peer, JsonObject message, JsonElement content) throws GeneralSecurityException {
        byte[] plaintext = Wire.JSON.toJson(content).getBytes(StandardCharsets.UTF_8);
        if (plaintext.length > 7000) throw new IllegalArgumentException("Encrypted content exceeds 7 KB");
        byte[] iv = new byte[12];
        RANDOM.nextBytes(iv);
        JsonObject result = new JsonObject();
        result.addProperty("iv", Wire.b64(iv));
        result.addProperty("data", Wire.b64(cipher(Cipher.ENCRYPT_MODE, identity, peer, iv, message).doFinal(plaintext)));
        return result;
    }

    static JsonElement unseal(Identity identity, JsonObject peer, JsonObject message)
            throws GeneralSecurityException, CharacterCodingException {
        JsonObject box = message.getAsJsonObject("cipher");
        byte[] iv = Wire.raw(Wire.string(box, "iv"), 12);
        byte[] ciphertext = Wire.raw(Wire.string(box, "data"), -1);
        if (ciphertext.length < 16 || ciphertext.length > 7016) throw new IllegalArgumentException("Invalid ciphertext size");
        byte[] plaintext = cipher(Cipher.DECRYPT_MODE, identity, peer, iv, message).doFinal(ciphertext);
        String json = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(plaintext)).toString();
        return Wire.JSON.fromJson(json, JsonElement.class);
    }
}
