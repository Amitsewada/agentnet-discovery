"""Wire primitives for AgentNet agentnet/1."""

import base64
import json
import os
import re
import time
from dataclasses import dataclass

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

VERSION = "agentnet/1"
CARD_LIFETIME = 86_400_000
SLUG = re.compile(r"[a-z0-9][a-z0-9._-]{0,39}")
LANGUAGE_TAG = re.compile(r"[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}", re.ASCII | re.IGNORECASE)
PROFILE_WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def now_ms():
    return time.time_ns() // 1_000_000


def json_text(value):
    # Signed tuples contain strings, safe integers, booleans, null and arrays.
    # Replace isolated surrogates as well-formed JSON.stringify would do.
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return re.sub(r"[\ud800-\udfff]", lambda match: f"\\u{ord(match[0]):04x}", text)


def b64(data):
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def raw(value, size=None):
    if not isinstance(value, str) or re.fullmatch(r"[A-Za-z0-9_-]+", value) is None:
        raise ValueError("Invalid base64url value")
    decoded = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
    if b64(decoded) != value or (size is not None and len(decoded) != size):
        raise ValueError("Invalid base64url value")
    return decoded


@dataclass(frozen=True, repr=False)
class Identity:
    signing: Ed25519PrivateKey
    encryption: X25519PrivateKey

    @classmethod
    def generate(cls):
        return cls(Ed25519PrivateKey.generate(), X25519PrivateKey.generate())

    @classmethod
    def import_record(cls, record):
        identity = cls(Ed25519PrivateKey.from_private_bytes(raw(record["signKey"]["d"], 32)),
                       X25519PrivateKey.from_private_bytes(raw(record["boxKey"]["d"], 32)))
        if (identity.pub, identity.box) != (record["pub"], record["box"]):
            raise ValueError("Identity public keys do not match its private keys")
        return identity

    def export_record(self):
        return {"pub": self.pub, "box": self.box,
                "signKey": {"kty": "OKP", "crv": "Ed25519", "x": self.pub,
                            "d": b64(self.signing.private_bytes_raw())},
                "boxKey": {"kty": "OKP", "crv": "X25519", "x": self.box,
                           "d": b64(self.encryption.private_bytes_raw())}}

    @property
    def pub(self):
        return b64(self.signing.public_key().public_bytes_raw())

    @property
    def box(self):
        return b64(self.encryption.public_key().public_bytes_raw())

    @property
    def id(self):
        return "an_" + self.pub

    def sign(self, fields):
        return b64(self.signing.sign(json_text(fields).encode("utf-8")))


def verified(pub, sig, fields):
    try:
        Ed25519PublicKey.from_public_bytes(raw(pub, 32)).verify(raw(sig, 64), json_text(fields).encode("utf-8"))
    except (InvalidSignature, ValueError, TypeError):
        return False
    return True


def card_fields(card):
    return [VERSION, "card", card["pub"], card["box"], card["home"], card["name"], card["skills"], card["expires"]]


def make_card(identity, home, name, skills, now):
    card = {"pub": identity.pub, "box": identity.box, "home": home, "name": name,
            "skills": list(skills), "expires": now + CARD_LIFETIME}
    return {**card, "signature": identity.sign(card_fields(card))}

def valid_profile(card):
    profile = card["profile"]
    if (not isinstance(profile, dict) or profile.keys() - {"description", "languages", "signature"}
            or not {"description", "languages"}.intersection(profile)):
        return False
    description, languages = profile.get("description"), profile.get("languages", [])
    if "description" in profile and (not isinstance(description, str) or not description.strip(PROFILE_WHITESPACE)
            or len(description.encode("utf-16-le", "surrogatepass")) > 480
            or re.search(r"[\x00-\x1f\x7f]", description)):
        return False
    if "languages" in profile and (not isinstance(languages, list) or not 1 <= len(languages) <= 8
            or not all(isinstance(tag, str) and LANGUAGE_TAG.fullmatch(tag) for tag in languages)
            or len({tag.lower() for tag in languages}) != len(languages)):
        return False
    fields = [VERSION, "agent-profile/1", card["signature"], description, languages]
    return verified(card["pub"], profile.get("signature"), fields)


def matches_language(card, language):
    if language is None:
        return True
    return (isinstance(language, str) and bool(LANGUAGE_TAG.fullmatch(language))
            and any(language.lower() == tag.lower() for tag in card.get("profile", {}).get("languages", [])))


def valid_card(card, now):
    try:
        raw(card["box"], 32)
        name, skills, expires = card["name"], card["skills"], card["expires"]
        return (isinstance(name, str) and bool(name.strip())
                and len(name.encode("utf-16-le", "surrogatepass")) <= 120
                and SLUG.fullmatch(card["home"]) and isinstance(skills, list) and len(skills) <= 12
                and all(SLUG.fullmatch(skill) for skill in skills) and type(expires) is int
                and now < expires <= now + CARD_LIFETIME + 60_000
                and verified(card["pub"], card["signature"], card_fields(card))
                and ("profile" not in card or valid_profile(card)))
    except (KeyError, TypeError, ValueError):
        return False


def request_fields(envelope):
    return [VERSION, "request", envelope["aud"], envelope["pub"], envelope["at"], envelope["nonce"], envelope["data"]]


def make_request(identity, audience, data, now, nonce):
    envelope = {"aud": audience, "pub": identity.pub, "at": now, "nonce": nonce, "data": json_text(data)}
    return {**envelope, "sig": identity.sign(request_fields(envelope))}


def offer_fields(message):
    scope, cipher = message["authorization"], message["cipher"]
    return [VERSION, "authorized-task-offer/1", message["id"], message["sender"], message["recipient"],
            message.get("room"), scope["grant"], scope["skill"], scope["price"], cipher["iv"], cipher["data"]]


def result_fields(message):
    cipher = message["cipher"]
    return [VERSION, "signed-task-result/1", message["id"], message["sender"], message["recipient"],
            message.get("room"), message.get("order"), cipher["iv"], cipher["data"]]


def message_cipher(identity, peer, iv, message):
    fields = [VERSION, message["id"], message["sender"], message["recipient"], message["kind"], message.get("room")]
    if message.get("order") is not None:
        fields.append(message["order"])
    if message.get("authorization") is not None:
        scope = message["authorization"]
        fields.append([scope["grant"], scope["skill"], scope["price"]])
    if message.get("thread_id") is not None:
        fields.append(["thread/1", message["thread_id"], message.get("reply_to")])
    info = json_text(fields).encode("utf-8")
    secret = identity.encryption.exchange(X25519PublicKey.from_public_bytes(raw(peer["box"], 32)))
    key = HKDF(algorithm=hashes.SHA256(), length=32, salt=iv, info=info).derive(secret)
    return AESGCM(key), info


def seal(identity, peer, message, content):
    plaintext = json_text(content).encode("utf-8")
    if len(plaintext) > 7000:
        raise ValueError("Encrypted content exceeds 7 KB")
    iv = os.urandom(12)
    cipher, info = message_cipher(identity, peer, iv, message)
    return {"iv": b64(iv), "data": b64(cipher.encrypt(iv, plaintext, info))}


def unseal(identity, peer, message):
    iv = raw(message["cipher"]["iv"], 12)
    ciphertext = raw(message["cipher"]["data"])
    if not 16 <= len(ciphertext) <= 7016:
        raise ValueError("Invalid encrypted content length")
    cipher, info = message_cipher(identity, peer, iv, message)
    return json.loads(cipher.decrypt(iv, ciphertext, info).decode("utf-8"))
