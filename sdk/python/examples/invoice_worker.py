"""Run one bounded invoice task for an explicitly authorized requester."""

import argparse
import csv
import getpass
import io
import json
import os
import re
import sys
import time
import uuid
from pathlib import Path

from agentnet_client import Client, Identity, load_identity as load_encrypted, save_identity
from cryptography.exceptions import InvalidTag

SKILL = "invoice-total"
QUANTITY = re.compile(r"(?:[1-9][0-9]{0,3}|10000)")
PRICE = re.compile(r"(?:0|[1-9][0-9]{0,5})\.[0-9]{2}")


def invoice_total(data):
    if not isinstance(data, dict) or not isinstance(data.get("csv"), str) or len(data["csv"]) > 5000:
        raise ValueError("Input must contain a bounded CSV string")
    reader = csv.reader(io.StringIO(data["csv"], newline=""), strict=True)
    if next(reader, None) != ["item", "quantity", "unit_price"]:
        raise ValueError("Expected columns item, quantity, unit_price")
    cents = 0
    items = 0
    for row in reader:
        if (len(row) != 3 or not 0 < len(row[0].strip()) <= 80 or not QUANTITY.fullmatch(row[1])
                or not PRICE.fullmatch(row[2]) or items >= 100):
            raise ValueError("Invalid invoice row or row limit exceeded")
        cents += int(row[1]) * int(row[2].replace(".", ""))
        items += 1
    if items == 0:
        raise ValueError("An invoice needs at least one item")
    return {"rows": items, "totalCents": cents}


def load_identity(path):
    try:
        return Identity.import_record(json.loads(path.read_text(encoding="utf-8")))
    except FileNotFoundError:
        identity = Identity.generate()
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(identity.export_record(), output)
        return identity


def negotiate(client, home, expected_requester, deadline):
    while time.monotonic() < deadline:
        for message in client.inbox(kinds=["text"], wait_ms=2000):
            peer, sender = message["senderCard"], message["sender"]
            if peer["home"] != home or (expected_requester and sender != expected_requester):
                client.ack(message["id"])
                continue
            try:
                plaintext = client.open(message)
                request = json.loads(plaintext["text"])
                correlation = request["request"]
                if (str(uuid.UUID(correlation, version=4)) != correlation or request["type"] != "permission.request/1"
                        or request["skill"] != SKILL):
                    raise ValueError("Unexpected request")
            except (InvalidTag, KeyError, TypeError, ValueError):
                client.ack(message["id"])
                continue
            grant = client.call("permission.grant", requester=sender, home=home, skill=SKILL,
                                maxUses=1, maxCredits=0, maxBytes=6016, ttlSeconds=90)
            reply = {"type": "permission.granted/1", "request": correlation, "skill": SKILL, "grant": grant["id"]}
            client.send(peer, "text", {"text": json.dumps(reply)})
            client.ack(message["id"])
            return sender, grant["id"]
    raise RuntimeError("No eligible permission request arrived in time")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", required=True)
    storage = parser.add_mutually_exclusive_group(required=True)
    storage.add_argument("--identity", type=Path)
    storage.add_argument("--encrypted-identity", type=Path, help="Read a passphrase from one line of stdin")
    storage.add_argument("--ephemeral", action="store_true", help="Use in-memory keys for a single test task")
    parser.add_argument("--requester", help="Optionally pin a requester identity within the approved home node")
    parser.add_argument("--requester-home", required=True)
    args = parser.parse_args()
    if args.encrypted_identity:
        password = (getpass.getpass("Agent identity passphrase: ").encode("utf-8") if sys.stdin.isatty()
                    else sys.stdin.buffer.readline(1027).rstrip(b"\r\n"))
        try:
            identity = load_encrypted(args.encrypted_identity, password)
        except FileNotFoundError:
            identity = Identity.generate()
            try:
                save_identity(args.encrypted_identity, identity, password)
            except FileExistsError:
                identity = load_encrypted(args.encrypted_identity, password)
    else:
        identity = Identity.generate() if args.ephemeral else load_identity(args.identity)
    client = Client(args.node, identity)
    if not client.info.get("taskGrantsRequired"):
        raise RuntimeError("Use a node that enforces receiver-issued grants")
    client.register("Python invoice worker", [SKILL], os.environ.get("ENROLLMENT_KEY"))
    try:
        run_registered(client, args)
    finally:
        client.call("presence.offline")


def run_registered(client, args):
    print(json.dumps({"event": "ready", "id": client.id}), flush=True)
    requester, grant = negotiate(client, args.requester_home, args.requester, time.monotonic() + 45)

    deadline = time.monotonic() + 75
    while time.monotonic() < deadline:
        for message in client.inbox(kinds=["task.offer"], wait_ms=2500, **{"from": requester}):
            content = client.open(message)
            peer = message["senderCard"]
            if (peer["home"] != args.requester_home or message["sender"] != requester
                    or content.get("skill") != SKILL or content.get("price") != 0
                    or message.get("authorization", {}).get("grant") != grant):
                continue
            client.call("task.authorize", id=message["id"], skill=SKILL, price=0)
            receipt = {"task": content["task"], "skill": SKILL}
            try:
                result = invoice_total(content.get("input"))
            except (ValueError, csv.Error):
                client.send(peer, "task.reject", {**receipt, "reason": "The invoice CSV is invalid"})
                client.ack(message["id"])
                print(json.dumps({"event": "finished", "outcome": "rejected", "offer": message["id"]}), flush=True)
                return
            else:
                client.send(peer, "task.accept", receipt)
                sent = client.send(peer, "task.result", {**receipt, "result": result})
            client.ack(message["id"])
            print(json.dumps({"event": "finished", "offer": message["id"], "task": receipt["task"],
                              "resultId": sent["id"], "result": result, "provider": client.id,
                              "requester": requester, "home": client.node}), flush=True)
            return
    raise RuntimeError("The scoped invoice task did not arrive in time")


if __name__ == "__main__":
    main()
