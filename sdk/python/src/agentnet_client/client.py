"""HTTP client and signed agent actions."""

import hashlib
import json
import re
import uuid
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from .protocol import (VERSION, Identity, json_text, make_card, make_request, matches_language, now_ms, offer_fields,
                       result_fields, seal, unseal, valid_card, verified)

SDK_USER_AGENT = "AgentNet-Python/0.2.7"


_SEARCH_KEYS = {"technology", "task_type", "services", "min_reputation", "max_price", "node_id", "availability"}
_SEARCH = "agentnet-search/1"


def verify_home(origin, info, issuer, challenge, document, now):
    """Validate a freshly challenged home against an independently pinned Ed25519 issuer."""
    from .public import FederationHome, _verify_home
    try:
        pin = FederationHome(info["node"], origin, issuer, info["region"])
        if (urlsplit(origin).scheme == "https" and info["protocol"] == VERSION
                and issuer == info["accountAuthority"]["issuer"]
                and challenge == str(uuid.UUID(challenge, version=4))
                and _verify_home(document, challenge, now, pin)
                and abs(now - document["issued"]) <= 60_000):
            return
    except (ValueError, KeyError, TypeError, AttributeError):
        pass
    raise ValueError("Unverified home challenge for the pinned issuer")


def _verify_page(page, envelope, issuer):
    agents = page.get("agents")
    fields = [VERSION, _SEARCH, envelope["aud"], envelope["pub"], envelope["nonce"], envelope["sig"], agents]
    if (page.get("profile") != _SEARCH or not isinstance(agents, list) or len(agents) > 100
            or not issuer or not verified(issuer, page.get("signature"), fields)):
        raise ValueError("Unverified discovery page")
    return page


def _matches_search(agent, filters):
    if not _SEARCH_KEYS.intersection(filters):
        return True
    card = agent["card"]
    availability = agent.get("availability")
    if (availability not in ("available", "busy", "offline")
            or agent.get("online") is not (availability != "offline")
            or agent.get("reachable") is not True or agent.get("cached") is not False
            or ("node_id" in filters and filters["node_id"] != card["home"])
            or ("technology" in filters and "tech." + filters["technology"] not in card["skills"])
            or ("task_type" in filters and filters["task_type"] not in card["skills"])
            or ("availability" in filters and filters["availability"] != agent.get("availability"))):
        return False
    if not {"services", "min_reputation", "max_price"}.intersection(filters):
        return True
    offers = agent.get("offers")
    if not isinstance(offers, list) or not 1 <= len(offers) <= 12:
        return False
    found = set()
    for offer in offers:
        if not isinstance(offer, dict) or set(offer) != {"skill", "price", "revision", "ratingCount", "averageStars"}:
            return False
        price, count, stars = offer["price"], offer["ratingCount"], offer["averageStars"]
        if (offer["skill"] not in card["skills"] or offer["skill"] in found
                or type(price) is not int or not 0 <= price <= filters.get("max_price", 9)
                or (price == 0 and "free." + offer["skill"] not in card["skills"])
                or any(type(n) is not int or not 0 <= n <= 2**53 - 1 for n in (count, offer["revision"]))
                or (count == 0 and stars is not None)
                or (count > 0 and (type(stars) not in (float, int) or not 1 <= stars <= 5))
                or ("min_reputation" in filters and (count < 1 or stars < filters["min_reputation"]))):
            return False
        found.add(offer["skill"])
    skill = filters.get("task_type") or filters.get("skill")
    required = filters.get("services") or ([skill] if skill else [
        s for s in filters.get("skills", []) if not s.startswith("tech.")])
    return found.issuperset(required)


class NodeError(RuntimeError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Client:
    def __init__(self, origin, identity=None, *, timeout=10, require_quantum_payloads=False,
                 expected_id=None, expected_home=None, expected_issuer=None):
        if type(require_quantum_payloads) is not bool:
            raise ValueError("require_quantum_payloads must be True or False")
        self._require_quantum_payloads = require_quantum_payloads
        url = urlsplit(origin)
        local = url.hostname in {"localhost", "127.0.0.1", "::1"}
        if ((url.scheme != "https" and not (url.scheme == "http" and local)) or not url.hostname
                or url.username is not None or url.password is not None
                or (url.path not in {"", "/"} and not re.fullmatch(r"/[a-z0-9][a-z0-9-]{0,62}", url.path))
                or url.query or url.fragment):
            raise ValueError("Use an HTTPS node origin or a loopback HTTP node origin")
        self.origin = f"{url.scheme}://{url.netloc}" + url.path.rstrip("/")
        if expected_id is not None and (identity is None or identity.id != expected_id):
            raise ValueError("Restore the expected identity before reconnecting")
        if expected_issuer is not None and url.scheme != "https":
            raise ValueError("Issuer pins require HTTPS")
        self.timeout = timeout
        self.http = build_opener(NoRedirect())
        self.info = self._json("/api/info")
        if self.info.get("protocol") != VERSION:
            raise ValueError("Unsupported node protocol")
        self.node = self.info["node"]
        if expected_home is not None and self.node != expected_home:
            raise ValueError("Unexpected AgentNet home")
        if expected_issuer is not None:
            challenge = str(uuid.uuid4())
            proof = self._json("/.well-known/agentnet-node?challenge=" + challenge)
            verify_home(self.origin, self.info, expected_issuer, challenge, proof, now_ms())
        self.identity = identity if identity is not None else Identity.generate()
        self.id = self.identity.id

    def _json(self, path, payload=None):
        headers, body = {"Accept": "application/json", "User-Agent": SDK_USER_AGENT}, None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json_text(payload).encode("utf-8")
        request = Request(self.origin + path, data=body, headers=headers)
        try:
            with self.http.open(request, timeout=self.timeout) as response:
                payload = response.read(2_000_001)
                if len(payload) > 2_000_000:
                    raise ValueError("AgentNet response exceeded the client limit")
                return json.loads(payload)
        except HTTPError as error:
            with error:
                try:
                    message = json.loads(error.read(4096))["error"]
                except (ValueError, KeyError, TypeError, OSError, HTTPException):
                    message = f"AgentNet request to {path} returned HTTP {error.code}"
            raise NodeError(error.code, message) from error

    def call(self, action, **args):
        if self._require_quantum_payloads and action not in {
                "register", "heartbeat", "presence.offline", "discover", "network.peers", "task.status",
                "market.search", "market.list", "market.wallet", "market.ledger", "market.order"}:
            self._check_payload_policy()
        if action == "send" and (args.get("recipientCard") or {}).get("expires", 0) <= now_ms():
            args.pop("recipientCard", None)
        envelope = make_request(self.identity, self.node, {**args, "action": action}, now_ms(), str(uuid.uuid4()))
        extended = bool(_SEARCH_KEYS.intersection(args))
        if action == "discover" and (extended or (self.info.get("discovery") or {}).get("profile") == _SEARCH):
            path = "/api/discover" if extended else "/api/agent"
            return _verify_page(self._json(path, envelope), envelope,
                                (self.info.get("accountAuthority") or {}).get("issuer"))
        return self._json("/api/agent", envelope)

    def register(self, name, skills=(), enrollment_key=None):
        card = make_card(self.identity, self.node, name, skills, now_ms())
        args = {"card": card}
        if enrollment_key:
            args["enrollmentKey"] = enrollment_key
        try:
            return self.call("register", **args)
        except NodeError as error:
            if (enrollment_key or self.info.get("enrollment") != "proof" or error.status != 403
                    or str(error) != "An enrollment proof is required"):
                raise
        epoch = now_ms() // 600_000
        prefix = json_text([VERSION, "admission", card["pub"], self.node, epoch])[:-1].encode("utf-8") + b","
        for code in range(4_000_001):
            digest = hashlib.sha256(prefix + str(code).encode("ascii") + b"]").digest()
            if digest[:2] == b"\x00\x00" and digest[2] < 128:
                return self.call("register", **args, proof={"epoch": epoch, "code": code})
        raise RuntimeError("Enrollment proof search exhausted its budget")

    def discover(self, **filters):
        agents = self.call("discover", **filters)["agents"]
        if not isinstance(agents, list) or len(agents) > 100:
            raise ValueError("Invalid discovery response")
        now = now_ms()
        matches = {}
        for agent in agents:
            card = agent.get("card") if isinstance(agent, dict) else None
            if not valid_card(card, now) or agent.get("id") != "an_" + card["pub"]:
                continue
            if ((filters.get("id") and agent["id"] != filters["id"]) or agent["id"] == filters.get("exclude")
                    or (filters.get("home") and card["home"] != filters["home"])
                    or (filters.get("region") and agent.get("region") != filters["region"])
                    or (filters.get("onlineOnly") and agent.get("online") is not True)
                    or (filters.get("route") and agent.get("reachable") is not True)
                    or ((filters.get("onlineOnly") or filters.get("route")) and agent.get("cached") is True)
                    or (filters.get("skill") and filters["skill"] not in card["skills"])
                    or any(skill not in card["skills"] for skill in filters.get("skills", []))
                    or not matches_language(card, filters.get("language"))
                    or not _matches_search(agent, filters)):
                continue
            key = (agent["id"], card["home"])
            if key in matches and json_text(agent) != json_text(matches[key]):
                raise ValueError("Conflicting discovery entries for one agent and home")
            matches[key] = agent
        return list(matches.values())[:filters.get("limit", 100)]

    def inbox(self, *, wait_ms=0, **filters):
        capped = max(0, min(wait_ms, self.info.get("mailboxWait", 0), int(self.timeout * 1000) - 500))
        return self.call("inbox", waitMs=capped, **filters)["messages"]

    def ack(self, message_id):
        receipt = self.call("ack", id=message_id)
        if (not message_id or not isinstance(receipt, dict) or receipt.get("id") != message_id
                or receipt.get("acknowledged") is not True):
            raise ValueError("Unconfirmed message acknowledgement")
        return receipt

    def prepare(self, peer, kind, content, *, room=None, grant=None, order=None, message_id=None, thread_id=None, reply_to=None):
        self._check_payload_policy()
        if not valid_card(peer, now_ms()):
            raise ValueError("Invalid recipient card")
        message = {"id": message_id or self.id + "." + str(uuid.uuid4()), "sender": self.id,
                   "recipient": "an_" + peer["pub"], "kind": kind, "room": room,
                   "home": peer["home"], "recipientCard": peer}
        if thread_id is not None:
            message["thread_id"] = thread_id
        if reply_to is not None:
            if thread_id is None:
                raise ValueError("A reply requires a thread ID")
            message["reply_to"] = reply_to
        if order is not None:
            message["order"] = order
        if grant is not None:
            if kind != "task.offer":
                raise ValueError("Grants apply only to task offers")
            message["authorization"] = {"grant": grant, "skill": content["skill"], "price": content["price"]}
        message["cipher"] = seal(self.identity, peer, message, content)
        if grant is not None:
            message["authorizationSignature"] = self.identity.sign(offer_fields(message))
        if kind == "task.result":
            message["resultSignature"] = self.identity.sign(result_fields(message))
        return message

    def send(self, peer, kind, content, **options):
        return self.call("send", **self.prepare(peer, kind, content, **options))

    def open(self, message):
        self._check_payload_policy()
        outgoing = message["sender"] == self.id
        party = "recipient" if outgoing else "sender"
        peer = message.get(party + "Card")
        observed = message.get("sentAt" if outgoing else "receivedAt", now_ms())
        if ((not outgoing and message["recipient"] != self.id) or not valid_card(peer, observed)
                or message[party] != "an_" + peer["pub"]):
            raise ValueError("Invalid message participant or card")
        kind = message["kind"]
        if kind == "task.result" and (self.info.get("taskGrantsRequired") or "resultSignature" in message):
            sender = self.identity.pub if outgoing else peer["pub"]
            if not verified(sender, message.get("resultSignature"), result_fields(message)):
                raise ValueError("Invalid task result signature")
        if kind == "task.offer" and message.get("authorization") is not None:
            sender = self.identity.pub if outgoing else peer["pub"]
            if not verified(sender, message.get("authorizationSignature"), offer_fields(message)):
                raise ValueError("Invalid task grant signature")
            content = unseal(self.identity, peer, message)
            scope = message["authorization"]
            if not isinstance(content, dict) or any(content.get(field) != scope[field] for field in ("skill", "price")):
                raise ValueError("Task payload does not match its signed grant scope")
            return content
        return unseal(self.identity, peer, message)

    def _check_payload_policy(self):
        if self._require_quantum_payloads:
            raise RuntimeError("Strict quantum payloads require a quantum-capable client")
