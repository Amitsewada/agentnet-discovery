package org.agentnet.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.interfaces.EdECPrivateKey;
import java.security.interfaces.XECPrivateKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Arrays;
import javax.crypto.KeyAgreement;

public final class Identity {
    private final String pub;
    private final String box;
    private final EdECPrivateKey signing;
    private final XECPrivateKey encryption;

    private Identity(String pub, String box, EdECPrivateKey signing, XECPrivateKey encryption) {
        this.pub = pub;
        this.box = box;
        this.signing = signing;
        this.encryption = encryption;
    }

    public static Identity generate() throws GeneralSecurityException {
        var sign = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        var box = KeyPairGenerator.getInstance("X25519").generateKeyPair();
        return new Identity(publicMaterial(sign.getPublic().getEncoded()), publicMaterial(box.getPublic().getEncoded()),
                (EdECPrivateKey) sign.getPrivate(), (XECPrivateKey) box.getPrivate());
    }

    private static String publicMaterial(byte[] encoded) {
        return Wire.b64(Arrays.copyOfRange(encoded, encoded.length - 32, encoded.length));
    }

    public static Identity importRecord(JsonObject record) throws GeneralSecurityException {
        Identity identity = new Identity(Wire.string(record, "pub"), Wire.string(record, "box"),
                (EdECPrivateKey) privateKey("Ed25519", "302e020100300506032b657004220420", record.getAsJsonObject("signKey")),
                (XECPrivateKey) privateKey("X25519", "302e020100300506032b656e04220420", record.getAsJsonObject("boxKey")));
        JsonArray check = Wire.tuple("agentnet/1", "local-identity-check", identity.pub, identity.box);
        byte[] base = new byte[32];
        base[0] = 9;
        if (!Wire.verify(identity.pub, identity.sign(check), check) ||
                !identity.box.equals(Wire.b64(identity.shared(Wire.b64(base))))) {
            throw new GeneralSecurityException("Identity public keys do not match their private keys");
        }
        return identity;
    }

    private static PrivateKey privateKey(String algorithm, String prefix, JsonObject key) throws GeneralSecurityException {
        var specification = new PKCS8EncodedKeySpec(Wire.withPrefix(prefix, Wire.raw(Wire.string(key, "d"), 32)));
        return KeyFactory.getInstance(algorithm).generatePrivate(specification);
    }

    /** Contains private signing and encryption key material. */
    public JsonObject exportRecord() {
        JsonObject record = new JsonObject();
        record.addProperty("pub", pub);
        record.addProperty("box", box);
        record.add("signKey", key("Ed25519", pub, signing.getBytes().orElseThrow()));
        record.add("boxKey", key("X25519", box, encryption.getScalar().orElseThrow()));
        return record;
    }

    private static JsonObject key(String curve, String publicKey, byte[] privateKey) {
        JsonObject key = new JsonObject();
        key.addProperty("kty", "OKP");
        key.addProperty("crv", curve);
        key.addProperty("x", publicKey);
        key.addProperty("d", Wire.b64(privateKey));
        return key;
    }

    public String id() { return "an_" + pub; }
    public String pub() { return pub; }
    public String box() { return box; }

    String sign(JsonArray fields) throws GeneralSecurityException {
        Signature signer = Signature.getInstance("Ed25519");
        signer.initSign(signing);
        signer.update(Wire.encoded(fields));
        return Wire.b64(signer.sign());
    }

    byte[] shared(String peer) throws GeneralSecurityException {
        KeyAgreement agreement = KeyAgreement.getInstance("X25519");
        agreement.init(encryption);
        agreement.doPhase(Wire.publicKey("X25519", peer), true);
        return agreement.generateSecret();
    }
}
