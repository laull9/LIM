"""Run Web product journeys against a disposable SQLite service and loopback OAuth provider."""
import argparse
from contextlib import closing
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
from tempfile import TemporaryFile
import time

from github_provider import github_provider
from run_server import WebSocket, client_frame


def verify_proxy_close(port):
    with WebSocket(port) as peer:
        peer.authenticate("f" * 64, expected="error")
        opcode, payload = peer.recv_frame()
        assert opcode == 8 and int.from_bytes(payload[:2], "big") == 1008
        # The browser may acknowledge a close after the upstream has sent its TCP FIN.
        assert peer.stream.read(1) == b""
        peer.socket.sendall(client_frame(payload, opcode))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("server", type=Path, help="Path to the xmake-built lim-server")
    parser.add_argument("--dev", action="store_true", help="exercise Vite's development server")
    args = parser.parse_args()
    server = args.server.resolve(strict=True)
    web = Path(__file__).resolve().parents[2] / "web"
    with socket.socket() as bound:
        bound.bind(("127.0.0.1", 0))
        port = bound.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    with github_provider(origin + "/auth/github/callback") as (issuer, _):
        env = {**os.environ, "LIM_GITHUB_CLIENT_ID": "lim-test", "LIM_GITHUB_CLIENT_SECRET": "fixture-secret",
               "LIM_GITHUB_ORIGIN": issuer}
        command = [sys.executable, "-B", web / "demo.py", server, "--web-port", str(port)]
        if not args.dev:
            command.append("--preview")
        with TemporaryFile(mode="w+") as errors, subprocess.Popen(
            command, env=env, start_new_session=True, stderr=errors
        ) as demo:
            try:
                deadline = time.monotonic() + 20
                while demo.poll() is None and time.monotonic() < deadline:
                    try:
                        with closing(HTTPConnection("127.0.0.1", port, timeout=1)) as client:
                            client.request("POST", "/rpc", json.dumps({"jsonrpc": "2.0", "id": 1,
                                "method": "auth.providers", "params": {}}), {"Content-Type": "application/json"})
                            if json.load(client.getresponse())["result"]["github"]["client_id"] == "lim-test":
                                break
                    except (OSError, ValueError, KeyError):
                        pass
                    time.sleep(0.1)
                else:
                    raise RuntimeError("Web fixture did not become ready")
                verify_proxy_close(port)
                journey = ["node", web / "e2e" / "journeys.mjs", origin]
                if args.dev:
                    journey.append("--dev")
                subprocess.run(journey, cwd=web, check=True, timeout=120)
            finally:
                if demo.poll() is None:
                    demo.send_signal(signal.SIGINT)
                    try:
                        demo.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        os.killpg(demo.pid, signal.SIGKILL)
                        demo.wait()
                errors.seek(0)
                diagnostics = errors.read()
                sys.stderr.write(diagnostics)
            assert "ws proxy error:" not in diagnostics, diagnostics
            assert "ws proxy socket error:" not in diagnostics, diagnostics


if __name__ == "__main__":
    main()
