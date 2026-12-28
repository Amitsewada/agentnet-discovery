package org.agentnet.client;

import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Set;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.bouncycastle.crypto.generators.SCrypt;

/** Encrypted agentnet-identity-backup/1 files, shared with the Python and Node clients. */
public final class IdentityArchive {
    private static final String FORMAT = "agentnet-identity-backup/1";
    private static final Set<String> FIELDS = Set.of("format", "salt", "iv", "tag", "ciphertext");
    private static final SecureRandom RANDOM = new SecureRandom();

    private IdentityArchive() {}

    private static Cipher cipher(int mode, byte[] password, byte[] salt, byte[] iv)
            throws GeneralSecurityException {
        if (password == null || password.length < 16 || password.length > 1024) {
            throw new IllegalArgumentException("Supply 16 to 1024 bytes of passphrase");
        }
        byte[] key = SCrypt.generate(password, salt, 1 << 17, 8, 1, 32);
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(mode, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
            cipher.updateAAD(Wire.encoded(Wire.tuple(FORMAT, Wire.b64(salt), Wire.b64(iv))));
            return cipher;
        } finally {
            Arrays.fill(key, (byte) 0);
        }
    }

    /** Publishes a complete new file in an operator-controlled directory; an existing file is preserved. */
    public static void save(Path destination, Identity identity, byte[] password)
            throws IOException, GeneralSecurityException {
        byte[] salt = new byte[16];
        byte[] iv = new byte[12];
        RANDOM.nextBytes(salt);
        RANDOM.nextBytes(iv);
        Cipher cipher = cipher(Cipher.ENCRYPT_MODE, password, salt, iv);
        byte[] plaintext = Wire.JSON.toJson(identity.exportRecord()).getBytes(StandardCharsets.UTF_8);
        byte[] sealed;
        try {
            sealed = cipher.doFinal(plaintext);
        } finally {
            Arrays.fill(plaintext, (byte) 0);
        }
        var envelope = new JsonObject();
        envelope.addProperty("format", FORMAT);
        envelope.addProperty("salt", Wire.b64(salt));
        envelope.addProperty("iv", Wire.b64(iv));
        envelope.addProperty("ciphertext", Wire.b64(Arrays.copyOf(sealed, sealed.length - 16)));
        envelope.addProperty("tag", Wire.b64(Arrays.copyOfRange(sealed, sealed.length - 16, sealed.length)));
        Path staged = Files.createTempFile(destination.toAbsolutePath().getParent(), ".agentnet-", ".tmp");
        try {
            try (FileChannel file = FileChannel.open(staged, StandardOpenOption.WRITE)) {
                ByteBuffer data = StandardCharsets.UTF_8.encode(Wire.JSON.toJson(envelope));
                while (data.hasRemaining()) file.write(data);
                file.force(true);
            }
            Files.createLink(destination, staged);
        } finally {
            Files.deleteIfExists(staged);
        }
    }

    /** Authenticates the archive and verifies both public/private key pairs before returning an identity. */
    public static Identity load(Path source, byte[] password) throws IOException, GeneralSecurityException {
        if (!Files.isRegularFile(source, LinkOption.NOFOLLOW_LINKS)) throw new IOException("Expected a regular archive");
        byte[] data;
        try (var input = Files.newInputStream(source, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
            data = input.readNBytes(8193);
        }
        if (data.length > 8192) throw new IOException("Identity archive too large");
        JsonObject envelope = Wire.JSON.fromJson(new String(data, StandardCharsets.UTF_8), JsonObject.class);
        if (envelope == null || !envelope.keySet().equals(FIELDS) || !FORMAT.equals(Wire.string(envelope, "format"))) {
            throw new GeneralSecurityException("Unsupported identity archive");
        }
        byte[] salt = Wire.raw(Wire.string(envelope, "salt"), 16);
        byte[] iv = Wire.raw(Wire.string(envelope, "iv"), 12);
        byte[] ciphertext = Wire.raw(Wire.string(envelope, "ciphertext"), -1);
        byte[] tag = Wire.raw(Wire.string(envelope, "tag"), 16);
        if (ciphertext.length == 0 || ciphertext.length > 4096) throw new GeneralSecurityException("Invalid archive payload");
        byte[] sealed = Arrays.copyOf(ciphertext, ciphertext.length + tag.length);
        System.arraycopy(tag, 0, sealed, ciphertext.length, tag.length);
        byte[] plaintext = cipher(Cipher.DECRYPT_MODE, password, salt, iv).doFinal(sealed);
        try {
            return Identity.importRecord(Wire.JSON.fromJson(new String(plaintext, StandardCharsets.UTF_8), JsonObject.class));
        } finally {
            Arrays.fill(plaintext, (byte) 0);
        }
    }
}
