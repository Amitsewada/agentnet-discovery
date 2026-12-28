"""Delegate one quantum-protected text task to the verified operator 0.1.4 runtime."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("role", choices=["buyer", "seller"])
    for field in ["node", "launcher", "state", "homes", "issuer", "signer", "peer_public"]:
        parser.add_argument(field, type=Path)
    parser.add_argument("peer_fingerprint")
    parser.add_argument("service")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{64}", args.peer_fingerprint):
        parser.error("Supply an independently approved lowercase SHA-256 fingerprint")
    text = sys.stdin.buffer.read(513) if args.role == "buyer" else b""
    if len(text) > 512:
        parser.error("Use at most 512 UTF-8 bytes")
    text.decode("utf-8", errors="strict")
    env = dict(os.environ, AGENTNET_PQ_SIGNER=str(args.signer.resolve(strict=True)),
               AGENTNET_PQ_PEER_PUBLIC=str(args.peer_public.resolve(strict=True)),
               AGENTNET_PQ_PEER_FINGERPRINT=args.peer_fingerprint)
    command = [str(args.node.resolve(strict=True)), str(args.launcher.resolve(strict=True)), "paid-pq",
               args.role, str(args.state.resolve()), str(args.homes.resolve(strict=True)),
               str(args.issuer.resolve(strict=True)), args.service, "text-insights"]
    completed = subprocess.run(command, input=text, stdout=subprocess.PIPE, env=env, timeout=240, check=True, shell=False)
    report = json.loads(completed.stdout)
    if (report["role"] != args.role or report["expected"]["skill"] != "text-insights"
            or report["ledger"]["verified"] is not True or report["expected"]["amount"] != 3):
        raise ValueError("Operator returned an unexpected paid task report")
    print(json.dumps(report, separators=(",", ":")))


if __name__ == "__main__":
    main()
