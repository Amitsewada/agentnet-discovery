"""Opt-in enrollment at the published pilot with a pinned signing key."""

import errno
import json
import re
import socket
import ssl
from dataclasses import dataclass
from secrets import choice
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener
from uuid import uuid4

from .client import Client, NodeError, NoRedirect, SDK_USER_AGENT
from .protocol import SLUG, VERSION, Identity, now_ms, raw, verified


PUBLIC_ORIGIN = "https://agentnet-amsewada.niftycucumber8.chatgpt.site"
PUBLIC_NODE = "agentnet-public"
PUBLIC_KEY = "GM7GBI1g6Kar-SDrmpaS_FAjh1aHNjp_kvkxc3DkSss"
PUBLIC_DIRECTORIES = (
    "https://amitsewada.github.io/agentnet-discovery/nodes.json",
    "https://agentnet-charlie.thevibehosting.com/.well-known/agentnet/nodes.json",
    "https://agentnet-delta.thevibehosting.com/.well-known/agentnet/nodes.json",
)


@dataclass(frozen=True)
class FederationHome:
    """A node and signing key approved by the operator for a declared region."""

    node: str
    url: str
    pub: str
    region: str


_HOSTS = {
    "w7s": (
        FederationHome("agentnet-w7s-alpha", "https://alpha--amitsewada.w7s.cloud/agentnet-hosting-check",
                       "6jj7k28Q46KFac9Hm37XTq_cri9vXbGCPTgEbo2fatk", "EU"),
        FederationHome("agentnet-w7s-bravo", "https://alpha--amitsewada.w7s.io/agentnet-bravo-node",
                       "6bhINOmHL_DCM6PRlNpU2tSSFQP9YdeAOO5rFCtkC08", "EU"),
    ),
    "standalone": (
        FederationHome("agentnet-vibe-charlie", "https://agentnet-charlie.thevibehosting.com",
                       "7kjSA62QJe_doI8vuVUizVrlt64BdGX8etyfzrLN4fk", "EU"),
        FederationHome("agentnet-vibe-delta", "https://agentnet-delta.thevibehosting.com",
                       "j-noHXOosySgM8PMGqvZdn_v7d33EVLuE1G3GJTy9Yw", "EU"),
    ),
}
_FEDERATION = tuple(pin for group in _HOSTS.values() for pin in group)
_PROVIDER = {pin.node: provider for provider, pins in _HOSTS.items() for pin in pins}


def _verify_home(doc, challenge, now, pin):
    if not isinstance(doc, dict):
        return False
    issued, expires = doc.get("issued"), doc.get("expires")
    capabilities = doc.get("capabilities")
    if (doc.get("url") != pin.url or doc.get("node") != pin.node
            or doc.get("pub") != pin.pub or doc.get("protocol") != VERSION
            or doc.get("challenge") != challenge or doc.get("region") != pin.region
            or type(doc.get("revision")) is not int or doc["revision"] < 1
            or type(issued) is not int or type(expires) is not int
            or issued > now + 60_000 or expires <= now or not 0 < expires - issued <= 300_000
            or not isinstance(capabilities, list) or len(capabilities) > 2
            or any(c not in ("directory", "messages") for c in capabilities)):
        return False
    fields = ("node", "pub", "protocol", "url", "region", "capabilities", "revision", "issued", "expires", "challenge")
    return verified(pin.pub, doc.get("signature"), ["agentnet-federation/1", "identity", *(doc[k] for k in fields)])


def _verified_client(pin, identity, timeout, *, federation=False, enrolling=True, require_quantum_payloads=False):
    client = Client(pin.url, identity=identity, timeout=timeout, require_quantum_payloads=require_quantum_payloads)
    if client.node != pin.node or (enrolling and client.info.get("enrollment") != "proof"):
        raise ValueError("Unexpected public node or enrollment policy")
    if federation and (client.info.get("region") != pin.region or client.info.get("taskGrantsRequired") is not True):
        raise ValueError("Unexpected federation region or task policy")
    challenge = str(uuid4())
    doc = client._json("/.well-known/agentnet-node?challenge=" + challenge)
    if not _verify_home(doc, challenge, now_ms(), pin):
        raise ValueError("Unable to verify the public node's signed identity")
    if federation and set(doc["capabilities"]) != {"directory", "messages"}:
        raise ValueError("The public node does not advertise federation discovery and messaging")
    return client


def _unavailable(error):
    if isinstance(error, NodeError):
        return error.status in (502, 503, 504)
    if isinstance(error, URLError):
        error = error.reason
    if isinstance(error, ssl.SSLError):
        return False
    if isinstance(error, socket.gaierror):
        return error.errno == socket.EAI_AGAIN
    return (isinstance(error, (TimeoutError, ConnectionRefusedError, ConnectionResetError,
                               ConnectionAbortedError))
            or isinstance(error, OSError) and error.errno in (errno.ENETUNREACH, errno.EHOSTUNREACH))


def _approved(homes):
    if not isinstance(homes, (tuple, list)) or not 1 <= len(homes) <= 24:
        raise ValueError("Supply one to 24 approved federation homes")
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    endpoint = rf"https://(?:{label}\.)+[a-z]{{2,63}}(?:/[a-z0-9][a-z0-9-]{{0,62}})?"
    for pin in homes:
        if (not isinstance(pin, FederationHome) or not isinstance(pin.node, str) or not SLUG.fullmatch(pin.node)
                or not isinstance(pin.url, str) or len(pin.url) > 180 or not re.fullmatch(endpoint, pin.url)
                or not isinstance(pin.region, str) or not re.fullmatch(r"[A-Z0-9-]{2,20}", pin.region)
                or pin.region == "UNSPECIFIED"):
            raise ValueError("Invalid federation home, HTTPS endpoint or region")
        raw(pin.pub, 32)
    for field in ("node", "url", "pub"):
        if len({getattr(pin, field) for pin in homes}) != len(homes):
            raise ValueError("Approved federation homes require distinct node IDs, URLs and keys")
    return homes


def discover_public_homes(*, region="EU", approved_homes=None, sources=PUBLIC_DIRECTORIES, timeout=10):
    """Read the first available HTTPS directory and return advertised, locally approved homes.

    A directory cannot introduce an enrollment origin, signing key or jurisdiction.
    Enrollment verifies the selected home with a fresh signed challenge.
    """
    pins = _FEDERATION if approved_homes is None else _approved(approved_homes)
    if not any(pin.region == region for pin in pins):
        raise ValueError("No locally approved homes in the requested region")
    if not isinstance(sources, (list, tuple)) or not 1 <= len(sources) <= 8:
        raise ValueError("Supply one to eight approved HTTPS directory URLs")
    for source in sources:
        if not isinstance(source, str) or len(source) > 512 or not re.fullmatch(
                r"https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:/[A-Za-z0-9._-]+)+", source):
            raise ValueError("Invalid HTTPS directory URL")
        if any(part in (".", "..") for part in urlsplit(source).path.split("/")):
            raise ValueError("Invalid HTTPS directory path")
    known = {pin.node: pin for pin in pins}
    http = build_opener(NoRedirect())
    for index, source in enumerate(sources):
        request = Request(source, headers={"Accept": "application/json", "User-Agent": SDK_USER_AGENT})
        try:
            with http.open(request, timeout=timeout) as response:
                if response.status != 200:
                    raise NodeError(response.status, "Directory did not return HTTP 200")
                payload = response.read(32769)
        except HTTPError as error:
            error.close()
            if error.code not in (502, 503, 504) or index + 1 == len(sources):
                raise NodeError(error.code, "Directory access failed") from error
            continue
        except OSError as error:
            if not _unavailable(error) or index + 1 == len(sources):
                raise
            continue
        if len(payload) > 32768:
            raise ValueError("Directory exceeds 32 KiB")
        records = json.loads(payload)
        if not isinstance(records, list) or not 1 <= len(records) <= 128:
            raise ValueError("Expected one to 128 directory records")
        advertised = []
        for entry in records:
            if not isinstance(entry, dict) or set(entry) != {"node", "pub", "url", "region"}:
                raise ValueError("Invalid directory record")
            candidate = FederationHome(**entry)
            _approved([candidate])
            if candidate.node in known:
                if candidate != known[candidate.node] or candidate in advertised:
                    raise ValueError("Directory conflicts with local node approval")
                if candidate.region == region:
                    advertised.append(candidate)
        if not advertised:
            raise ValueError("Directory advertises no locally approved homes in the requested region")
        return tuple(advertised)


def join_public(name, skills=(), *, identity=None, timeout=10, require_quantum_payloads=False):
    """Enroll using the public pilot. Names and skills become discoverable.

    The pilot does not declare a country of operation. For deployments with
    jurisdiction requirements, use Client with an approved operator instead.
    Supplying a saved identity keeps the agent ID across restarts.
    """
    client = _verified_client(FederationHome(PUBLIC_NODE, PUBLIC_ORIGIN, PUBLIC_KEY, "UNSPECIFIED"), identity, timeout,
                              require_quantum_payloads=require_quantum_payloads)
    client.register(name, skills)
    return client


def resume_public_federation(identity, home, *, region="EU", timeout=10, approved_homes=None, require_quantum_payloads=False):
    """Reconnect to a saved federation home and verify the agent's current signed card."""
    if not isinstance(identity, Identity) or not isinstance(home, str) or not home:
        raise ValueError("Supply the saved signing and encryption identity and original home node ID")
    pins = _FEDERATION if approved_homes is None else _approved(approved_homes)
    pin = next((p for p in pins if p.node == home and p.region == region), None)
    if pin is None:
        raise ValueError("The saved home is outside the approved region or node list")
    client = _verified_client(pin, identity, timeout, federation=True, enrolling=False,
                              require_quantum_payloads=require_quantum_payloads)
    # Signed discovery verifies the active card and filters the response by ID, home and region.
    matches = client.discover(id=identity.id, home=home, region=region, limit=1)
    if not matches or matches[0].get("cached") is True or matches[0]["card"]["box"] != identity.box:
        raise ValueError("The home did not return an active local card matching the saved identity")
    return client


def resume_protected_home(identity, primary, standby, *, timeout=10, require_quantum_payloads=False):
    """Resume the saved account at the active endpoint of a preconfigured, fenced home.

    The standby serves signed cards only after promotion. While dormant it returns
    503. Trust, region, admission and policy failures stop reconnection.
    """
    for pin in (primary, standby):
        _approved([pin])
    if ((primary.node, primary.pub, primary.region) != (standby.node, standby.pub, standby.region)
            or primary.url.split("/")[2] == standby.url.split("/")[2]):
        raise ValueError("Protected endpoints require the same home, key and region on distinct hosts")
    try:
        return resume_public_federation(identity, standby.node, region=standby.region,
                                        timeout=timeout, approved_homes=[standby], require_quantum_payloads=require_quantum_payloads)
    except (NodeError, OSError) as error:
        if not _unavailable(error):
            raise
    return resume_public_federation(identity, primary.node, region=primary.region,
                                    timeout=timeout, approved_homes=[primary], require_quantum_payloads=require_quantum_payloads)


def join_public_federation(name, skills=(), *, region="EU", identity=None, home=None, timeout=10, approved_homes=None,
                           directory_sources=None, require_quantum_payloads=False):
    """Enroll at one pinned home in the requested region. The bundled pilot supports EU.

    Optional approved_homes is an ordered list or tuple of operator-approved FederationHome
    pins. Fresh agents may switch homes during read-only availability checks. Enrollment
    writes go to one home only. To reuse an identity, supply its saved home node ID.
    """
    if identity is not None and home is None:
        raise ValueError("Supply the saved home node ID when reusing an identity")
    pins = _FEDERATION if approved_homes is None else _approved(approved_homes)
    if directory_sources is not None:
        pins = discover_public_homes(region=region, approved_homes=pins, sources=directory_sources, timeout=timeout)
    eligible = [pin for pin in pins if pin.region == region and (home is None or pin.node == home)]
    if not eligible:
        raise ValueError("No approved federation home matches the requested region and node")
    pin = choice(eligible) if approved_homes is None else eligible[0]
    while True:
        eligible.remove(pin)
        try:
            client = _verified_client(pin, identity, timeout, federation=True, require_quantum_payloads=require_quantum_payloads)
            break
        except (NodeError, OSError) as error:
            if not eligible or not _unavailable(error):
                raise
        if approved_homes is None:
            prior_provider = _PROVIDER[pin.node]
            pin = next((p for p in eligible if _PROVIDER[p.node] != prior_provider), eligible[0])
        else:
            pin = eligible[0]
    # A lost registration response may hide a committed write. Keep it outside the retry loop.
    client.register(name, skills)
    return client
