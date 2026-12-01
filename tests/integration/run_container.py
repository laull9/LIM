"""Smoke-test the packaged service through its single published HTTP port."""

import argparse
import base64
from contextlib import closing, contextmanager
import re
import socket
import struct
import subprocess
import time
from uuid import UUID, uuid4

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


def verify_grpc(client, container, identity, room):
    auth = f"Bearer {identity['access_token']}"
    generation = identity["generation"]
    status, _ = client.request("GET", "/v1/sync/catalog", headers={
        "Authorization": auth, "LIM-Generation": generation,
    })
    assert status == 200 and client.last_headers["LIM-RPC-Transport"] == "grpc-web"

    # ReadRequest fields 1 (generation) and 2 (conversation), both 16-byte IDs.
    request = b"\x0a\x10" + UUID(generation).bytes + b"\x12\x10" + UUID(room).bytes
    frame = struct.pack("!BI", 0, len(request)) + request
    path = "/lim.rpc.v1.Chat/ReadEvents"
    status, response = client.request("POST", path, frame, headers={
        "Authorization": auth, "Content-Type": "application/grpc-web+proto",
    })
    assert status == 200 and client.last_headers["Content-Type"] == "application/grpc-web+proto"
    tag, size = struct.unpack_from("!BI", response)
    assert tag == 0 and b"persisted across container replacement" in response[5:5 + size]
    assert response[5 + size:] == b"\x80" + struct.pack("!I", 16) + b"grpc-status: 0\r\n"

    port = re.search(r"gRPC listening 127\.0\.0\.1:(\d+)", docker("logs", container).stdout)
    assert port, "Native gRPC listener was not started"
    native = subprocess.run([
        "docker", "exec", "-i", container, "curl", "-fsS", "--http2-prior-knowledge", "--max-time", "5",
        "-H", f"Authorization: {auth}", "-H", "Content-Type: application/grpc", "-H", "TE: trailers",
        "--data-binary", "@-", "--dump-header", "-", "--output", "/dev/null",
        f"http://127.0.0.1:{port[1]}{path}",
    ], input=frame, capture_output=True, timeout=10, check=True)
    assert b"grpc-status: 0" in native.stdout.lower(), native.stdout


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
            verify_grpc(client, name, bob, room)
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
            verify_grpc(client, name, returned, room)
    finally:
        docker("volume", "rm", volume, check=False)
    print("Image served SPA, RPC, gRPC-Web, native gRPC and WebSocket. Recreating it preserved data.")


if __name__ == "__main__":
    main()
