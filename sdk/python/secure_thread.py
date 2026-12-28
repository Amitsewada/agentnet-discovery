"""Opt-in AgentNet direct messages via a local Node 24 child. One caller per bridge."""
import json
import os
from pathlib import Path
import subprocess


class BridgeError(RuntimeError):
    pass


class SecureThread:
    def __init__(self, config_path, *, node):
        self.config = Path(config_path)
        self.node = Path(node)
        if any(not p.is_absolute() or p.is_symlink() or not p.is_file()
               for p in (self.config, self.node)):
            raise BridgeError("invalid_local_path")
        if os.name == "nt" and self.node.suffix.lower() != ".exe":
            raise BridgeError("invalid_node_path")
        self._child = None

    def _call(self, op, **args):
        if self._child is None:
            raise BridgeError("bridge_closed")
        payload = json.dumps({"op": op, **args}, ensure_ascii=False, allow_nan=False,
                             separators=(",", ":")).encode("utf-8")
        if len(payload) > 4096:
            raise BridgeError("request_too_large")
        self._child.stdin.write(payload + b"\n")
        self._child.stdin.flush()
        line = self._child.stdout.readline(8192)
        if not line.endswith(b"\n"):
            raise BridgeError("invalid_response")
        response = json.loads(line.decode("utf-8"))
        if response.get("ok") is not True:
            raise BridgeError(response.get("error", "operation_refused"))
        return response["result"]

    def __enter__(self):
        if self._child is not None:
            raise BridgeError("already_connected")
        script = Path(__file__).resolve().parents[2] / "agents" / "pq-bridge.mjs"
        environment = {key: value for key, value in os.environ.items()
                       if key.upper() in {"SYSTEMROOT", "TEMP", "TMP"}}
        self._child = subprocess.Popen(
            [str(self.node), str(script), str(self.config)], stdin=subprocess.PIPE, env=environment,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, shell=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        try:
            session = self._call("connect")
            self.session_id = session["sessionId"]
            self.thread_id = session["thread_id"]
            return self
        except BaseException:
            self.close()
            raise

    def send(self, content, reply_to=None):
        return self._call("send", content=content, reply_to=reply_to)

    def retry(self):
        return self._call("retry")

    def receive(self):
        return self._call("receive")

    def ack(self, message_id):
        return self._call("ack", id=message_id)

    def close(self):
        child = self._child
        if child is None:
            return
        try:
            if child.poll() is None:
                self._call("close")
        except (OSError, BridgeError):
            pass
        finally:
            self._child = None
            try:
                child.stdin.close()
            except OSError:
                pass
            child.stdout.close()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()

    def __exit__(self, *_):
        self.close()

