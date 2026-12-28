"""Password-protected identities compatible with the Node identity:backup format."""

import json
import os
import stat
import tempfile
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

from .protocol import Identity, b64, json_text, raw

FORMAT = "agentnet-identity-backup/1"


def _cipher(password, salt):
    if not isinstance(password, bytes) or not 16 <= len(password) <= 1024:
        raise ValueError("Supply 16 to 1024 bytes of passphrase")
    key = Scrypt(salt=salt, length=32, n=2**17, r=8, p=1).derive(password)
    return AESGCM(key)


def save_identity(path, identity, password):
    """Create a new encrypted file. Concurrent writers cannot replace an existing identity."""
    path = Path(path)
    salt, iv = os.urandom(16), os.urandom(12)
    header = [FORMAT, b64(salt), b64(iv)]
    encrypted = _cipher(password, salt).encrypt(iv, json_text(identity.export_record()).encode(), json_text(header).encode())
    envelope = dict(format=FORMAT, salt=header[1], iv=header[2], ciphertext=b64(encrypted[:-16]), tag=b64(encrypted[-16:]))
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".agentnet-", delete=False) as output:
        staged = Path(output.name)
        try:
            output.write(json_text(envelope).encode())
            output.flush()
            os.fsync(output.fileno())
            output.close()
            os.link(staged, path)
        finally:
            output.close()
            staged.unlink(missing_ok=True)


def load_identity(path, password):
    """Authenticate and decrypt an encrypted identity file from an operator-controlled directory."""
    expected = os.lstat(path)
    if not stat.S_ISREG(expected.st_mode) or expected.st_size > 8192:
        raise ValueError("Expected a small regular identity archive")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags), "rb") as source:
        actual = os.fstat(source.fileno())
        if not stat.S_ISREG(actual.st_mode) or not os.path.samestat(expected, actual):
            raise ValueError("Identity archive changed during open")
        data = source.read(8193)
        if len(data) > 8192:
            raise ValueError("Identity archive is too large")
    envelope = json.loads(data.decode("utf-8"))
    if not isinstance(envelope, dict) or set(envelope) != {"format", "salt", "iv", "ciphertext", "tag"} or envelope["format"] != FORMAT:
        raise ValueError("Unsupported identity archive")
    salt, iv = raw(envelope["salt"], 16), raw(envelope["iv"], 12)
    ciphertext, tag = raw(envelope["ciphertext"]), raw(envelope["tag"], 16)
    if not 1 <= len(ciphertext) <= 4096:
        raise ValueError("Invalid identity archive payload")
    aad = json_text([FORMAT, envelope["salt"], envelope["iv"]]).encode()
    try:
        plaintext = _cipher(password, salt).decrypt(iv, ciphertext + tag, aad)
    except InvalidTag as error:
        raise ValueError("Identity archive authentication failed") from error
    record = json.loads(plaintext.decode("utf-8"))
    return Identity.import_record(record)
