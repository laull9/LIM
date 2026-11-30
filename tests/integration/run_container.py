"""Smoke-test the packaged service through its single published HTTP port."""

import argparse
import base64
from contextlib import closing, contextmanager
import re
import socket
import subprocess
import time
from uuid import uuid4

from run_server import Client, WebSocket, success


def docker(*args, check=True):
    return subprocess.run(["docker", *args], check=check, text=True, capture_output=True, timeout=30)


@contextmanager
def running(image, name, volume, port):
    try:
        result = docker("run", "-d", "--name", name, "-v", f"{volume}:/data",
                        "-p", f"127.0.0.1:{port}:8080", "-e",
                        f"LIM_PUBLIC_ORIGIN=http://localhost:{port}", image)
        assert result.stdout.strip()
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                with closing(Client(port)) as client:
                    if client.request("GET", "/health/ready")[0] == 200:
                        break
            except OSError:
                pass
            time.sleep(0.2)
        else:
            raise RuntimeError("Container did not become ready")
        yield
    except Exception as error:
        logs = docker("logs", name, check=False)
        print(logs.stdout + logs.stderr, flush=True)
        if isinstance(error, subprocess.CalledProcessError):
            print(error.stderr, flush=True)
        raise
    finally:
        docker("stop", name, check=False)
        docker("rm", name, check=False)


def verify_web(client, origin):
    status, index = client.request("GET", "/")
    assert status == 200 and b'id="root"' in index
    assert client.last_headers["Cache-Control"] == "no-cache"
    for path in (f"/c/{uuid4()}", "/auth/github/callback?code=fixture"):
        assert client.request("GET", path) == (200, index)
    asset = re.search(rb'src="(/assets/[^"]+\.js)"', index)
    assert asset and client.request("GET", asset[1].decode())[0] == 200
    assert "immutable" in client.last_headers["Cache-Control"]
    assert client.request("GET", "/assets/missing.js")[0] == 404
    assert client.request("GET", "/v1/missing")[0] == 404
    providers = success(client, "auth.providers", {})
    assert providers["email"] and providers["passkey_origin"] == origin


def send_message(client, port, origin, alice, bob):
    generation = alice["generation"]
    client.tokens.update(sender=alice["access_token"], reader=bob["access_token"])
    room = success(client, "conversation.start", {
        "generation": generation, "account_ids": [bob["account"]],
    }, "sender")["conversation_id"]
    body = "persisted across container replacement"
    with WebSocket(port, origin) as ws:
        ws.authenticate(bob["access_token"], generation)
        ws.subscribe([room])
        result = success(client, "message.send", {
            "generation": generation, "conversation_id": room, "client_message_id": str(uuid4()),
            "content_type": "text/plain", "text": body,
        }, "sender")
        assert result["seq"] == "1"
        assert ws.recv_json("sync.hint")["conversation_id"] == room
    return room, body


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image")
    args = parser.parse_args()
    name = f"lim-smoke-{uuid4().hex[:12]}"
    volume = name + "-data"
    with closing(socket.socket()) as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    origin = f"http://localhost:{port}"
    docker("volume", "create", volume)
    try:
        def credentials(username):
            return {"username": username, "password": "lim-smoke-password",
                    "device_id": str(uuid4()), "device_name": "Container smoke test"}

        alice_login = credentials("container_alice")
        bob_login = credentials("container_bob")
        with running(args.image, name, volume, port), closing(Client(port)) as client:
            verify_web(client, origin)
            alice = success(client, "account.register", {
                **alice_login, "display_name": "Alice",
            })
            bob = success(client, "account.register", {
                **bob_login, "display_name": "Bob",
            })
            room, body = send_message(client, port, origin, alice, bob)
        with running(args.image, name, volume, port), closing(Client(port)) as client:
            returned = success(client, "account.login", bob_login)
            for key in ("account", "device", "generation"):
                assert returned[key] == bob[key]
            client.tokens["reader"] = returned["access_token"]
            page = success(client, "conversation.events", {
                "generation": returned["generation"], "conversation_id": room, "after": "0",
            }, "reader")
            assert len(page["events"]) == 1
            assert base64.b64decode(page["events"][0]["payload_base64"]).decode() == body
    finally:
        docker("volume", "rm", volume, check=False)
    print("Image served SPA, assets, RPC and authenticated WebSocket. Recreating it preserved data.")


if __name__ == "__main__":
    main()
