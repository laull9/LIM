"""Exercise the server with real HTTP clients and disposable databases."""

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager
import hashlib
from github_provider import challenge, github_provider
import hmac
import http.client
import json
import os
import select
import selectors
import socket
import subprocess
import struct
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
import time
import uuid


def uid(n):
    return str(uuid.UUID(int=n, version=4))


GENERATION = uid(1)
ROOM = uid(2)
KEY = uid(3)
ALICE = uid(10)
BOB = uid(20)
TOKENS = {"operator": "12" * 32, "alice": "34" * 32, "bob": "56" * 32}
RTC_CONFIG = {
    "stun_urls": ["stun:stun.example.test:3478"],
    "turn_urls": ["turn:turn.example.test:3478?transport=udp", "turns:turn.example.test:5349"],
    "turn_shared_secret": "integration-fixture-turn-secret",
    "turn_ttl_seconds": 321,
}


def digest(name):
    return hashlib.sha256(TOKENS[name].encode()).hexdigest()


@contextmanager
def running_server(test, config, env, *, with_pid=False, with_grpc=False):
    log = config.with_suffix(".log")
    with log.open("w+") as output:
        with subprocess.Popen([test, "--config", config], env=env, text=True,
                              stdout=subprocess.PIPE, stderr=output) as process:
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(process.stdout, selectors.EVENT_READ)
                    if not selector.select(15):
                        raise RuntimeError("server did not announce readiness")
                expected = "listening 127.0.0.1:"
                line = process.stdout.readline()
                assert line.startswith(expected), line
                port = int(line.removeprefix(expected))
                if with_grpc:
                    prefix = "gRPC listening 127.0.0.1:"
                    announced = process.stdout.readline()
                    assert announced.startswith(prefix), announced
                    yield port, int(announced.removeprefix(prefix))
                else:
                    yield (port, process.pid) if with_pid else port
                process.terminate()
                exit_code = process.wait(timeout=10)
                assert exit_code == 0, f"lim-server exited with {exit_code}"
                output.seek(0)
                stderr_text = output.read()
                assert "Bad file descriptor" not in stderr_text, stderr_text
                assert "read http header error" not in stderr_text, stderr_text
                assert "async_write error:" not in stderr_text, stderr_text
            except BaseException:
                output.seek(0)
                print(output.read(), flush=True)
                raise
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=5)


def call(method, params=None, request_id="test"):
    request = {"jsonrpc": "2.0", "id": request_id, "method": method}
    if params is not None:
        request["params"] = params
    return request


class Client:
    def __init__(self, port, tokens=TOKENS):
        self.connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        self.tokens = dict(tokens)

    def close(self):
        self.connection.close()

    def request(self, method, path, body=None, headers=None):
        self.connection.request(method, path, body, headers or {})
        response = self.connection.getresponse()
        self.last_headers = response.headers
        return response.status, response.read()

    def raw(self, body, actor=None):
        headers = {"Content-Type": "application/json"}
        if actor:
            headers["Authorization"] = f"Bearer {self.tokens[actor]}"
        code, data = self.request("POST", "/rpc", body, headers)
        assert code in (200, 204), (code, data)
        if code == 204:
            assert data == b""
            return None
        return json.loads(data)

    def rpc(self, request, actor=None):
        return self.raw(json.dumps(request, separators=(",", ":")).encode(), actor)


def websocket_request(port, origin=None, protocols="lim.v1"):
    key = base64.b64encode(os.urandom(16)).decode()
    fields = [
        "GET /v1/ws HTTP/1.1", f"Host: 127.0.0.1:{port}", "Connection: Upgrade",
        "Upgrade: websocket", f"Sec-WebSocket-Key: {key}", "Sec-WebSocket-Version: 13",
        f"Sec-WebSocket-Protocol: {protocols}", "Sec-WebSocket-Extensions: permessage-deflate",
    ]
    if origin is not None:
        fields.append(f"Origin: {origin}")
    return ("\r\n".join(fields) + "\r\n\r\n").encode()


def verify_upgrade(headers):
    lines = headers.split(b"\r\n")
    assert lines[0].startswith(b"HTTP/1.1 101 "), headers
    values = dict(line.lower().split(b": ", 1) for line in lines[1:] if b": " in line)
    assert values[b"sec-websocket-protocol"] == b"lim.v1", headers
    assert b"sec-websocket-extensions" not in values, headers


def client_frame(payload, opcode=1):
    assert len(payload) <= 65535
    mask = os.urandom(4)
    size = len(payload)
    header = bytes((0x80 | opcode, 0x80 | min(size, 126)))
    if size >= 126:
        header += struct.pack("!H", size)
    return header + mask + bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload))


class WebSocket:
    def __init__(self, port, origin=None, protocols="lim.v1"):
        self.socket = socket.create_connection(("127.0.0.1", port), timeout=8)
        self.stream = self.socket.makefile("rb")
        try:
            self.socket.sendall(websocket_request(port, origin, protocols))
            headers = bytearray()
            while line := self.stream.readline():
                headers += line
                if line == b"\r\n":
                    break
            verify_upgrade(bytes(headers))
            challenge = self.recv_json("session.challenge")
            assert challenge["v"] == 1 and challenge["expires_in"] == 5
            assert len(challenge["nonce"]) == 64 and len(bytes.fromhex(challenge["nonce"])) == 32
        except BaseException:
            self.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        self.stream.close()
        self.socket.close()

    def recv_frame(self):
        header = self.stream.read(2)
        if not header:
            return 8, b""
        flags, size = header
        assert flags & 0x80 and not size & 0x80, header
        if size in (126, 127):
            size, = struct.unpack("!H" if size == 126 else "!Q",
                                  self.stream.read(2 if size == 126 else 8))
        return flags & 0x0f, self.stream.read(size)

    def recv_json(self, kind):
        opcode, payload = self.recv_frame()
        assert opcode == 1, (opcode, payload, kind)
        message = json.loads(payload)
        assert message["type"] == kind, message
        return message

    def send(self, kind, **fields):
        payload = json.dumps({"v": 1, "type": kind, **fields}).encode()
        self.socket.sendall(client_frame(payload))

    def authenticate(self, token, generation=GENERATION, expected="session.ready"):
        self.send("session.authenticate", token=token, generation=generation)
        return self.recv_json(expected)

    def subscribe(self, rooms):
        self.send("subscribe", conversations=rooms)
        return self.recv_json("subscribed")["conversations"]


def error(response, code, name=None):
    assert response["error"]["code"] == code, response
    assert response["jsonrpc"] == "2.0" and "result" not in response, response
    if name:
        assert response["error"]["data"]["name"] == name, response


def server_config(directory, backend, env=None, conninfo=None, **options):
    config = directory / "lim-server.json"
    config.write_text(json.dumps({
        "port": 0,
        "generation": GENERATION,
        "storage": {"backend": backend, "file": "server.db"},
        "operator_token_sha256": digest("operator"),
        "devices": [
            {"account": uid(11), "device": ALICE, "credential": uid(12),
             "token_sha256": digest("alice")},
            {"account": uid(21), "device": BOB, "credential": uid(22),
             "token_sha256": digest("bob")},
        ],
        **options,
    }), encoding="utf-8")
    env = dict(os.environ if env is None else env)
    if conninfo:
        env["LIM_SERVER_PG"] = conninfo
    return config, env


def verify_recovery(test, directory, backend, backup, env=None, conninfo=None):
    source, env = server_config(directory, backend, env, conninfo)
    original = json.loads(source.read_text(encoding="utf-8"))
    recovered_generation = uid(706)
    new_tokens = {"operator": "91" * 32, "alice": "92" * 32}
    commands = {"generation": GENERATION, "conversation_id": ROOM}
    send = {**commands, "client_message_id": KEY, "content_type": "text/plain",
            "text": "before snapshot"}
    later = {**send, "client_message_id": uid(707), "text": "only in source"}

    def success(client, method, params, actor):
        reply = client.rpc(call(method, params), actor)
        assert "result" in reply, reply
        return reply["result"]

    with running_server(test, source, env) as port:
        client = Client(port)
        try:
            assert rest(client, "GET", "/v1/rtc/ice-servers", TOKENS["alice"]) == (
                200, {"ice_servers": [], "ttl_seconds": 600})
            success(client, "conversation.create", {**commands, "profile": "host"}, "operator")
            for device in (ALICE, BOB):
                success(client, "conversation.set_member",
                        {**commands, "device_id": device, "active": True}, "operator")
            assert success(client, "message.send", send, "alice")["seq"] == "1"
            restored_conninfo, block_generation_change = backup(directory)
            assert success(client, "message.send", later, "alice")["seq"] == "2"
            success(client, "device.revoke", {"generation": GENERATION, "device_id": BOB},
                    "operator")
        finally:
            client.close()

    restored_env = {**env}
    if restored_conninfo:
        restored_env["LIM_SERVER_PG"] = restored_conninfo
    approved = {**original["devices"][0], "credential": uid(708),
                "token_sha256": hashlib.sha256(new_tokens["alice"].encode()).hexdigest()}
    replacement = {**original, "generation": recovered_generation,
                   "operator_token_sha256": hashlib.sha256(new_tokens["operator"].encode()).hexdigest(),
                   "storage": {**original["storage"], "file": "restored.db"},
                   "devices": [approved]}
    new_config = directory / "restored.json"
    command = [test, "--config", new_config, "--recover-from", source]

    def attempt(config, expected, message):
        new_config.write_text(json.dumps(config), encoding="utf-8")
        result = subprocess.run(command, env=restored_env, capture_output=True, text=True,
                                timeout=15)
        assert result.returncode == expected, result
        assert message in (result.stderr if expected else result.stdout), result

    if backend == "sqlite":
        attempt({**replacement, "storage": {"backend": "sqlite", "file": "missing.db"}},
                1, "cannot connect")
        assert not (directory / "missing.db").exists()
    attempt({**replacement, "operator_token_sha256": original["operator_token_sha256"]},
            1, "rotate all")
    attempt({**replacement, "generation": GENERATION}, 1, "unchanged generation")
    attempt({**replacement, "devices": [{**approved, "account": uid(709)}]},
            1, "different account")
    attempt({**replacement, "devices": [{**approved, "credential": uid(12)}]},
            1, "credential ID already exists")
    block_generation_change(True)
    attempt(replacement, 1, "cannot apply recovery")
    block_generation_change(False)
    attempt(replacement, 0, f"recovered generation={recovered_generation}")
    attempt(replacement, 1, "generation does not match")

    with running_server(test, new_config, restored_env) as port:
        old = Client(port)
        client = Client(port, new_tokens)
        try:
            request = {**commands, "generation": recovered_generation, "after": "0"}
            error(old.rpc(call("conversation.events", request), "alice"), -32001)
            error(old.rpc(call("conversation.events", request), "bob"), -32001)
            error(client.rpc(call("conversation.events", {**request, "generation": GENERATION}),
                             "alice"), -32009, "recovery_required")
            page = success(client, "conversation.events", request, "alice")
            assert page["up_to"] == "1" and len(page["events"]) == 1, page
            assert base64.b64decode(page["events"][0]["payload_base64"]) == b"before snapshot", page
            replay = success(client, "message.send", {**send, "generation": recovered_generation},
                             "alice")
            assert replay["seq"] == "1" and replay["replayed"], replay
            join = {**commands, "generation": recovered_generation, "device_id": BOB, "active": True}
            error(old.rpc(call("conversation.set_member", join), "operator"), -32003)
            error(client.rpc(call("conversation.set_member", join), "operator"),
                  -32001, "device_revoked")
            written = success(client, "message.send",
                              {**later, "generation": recovered_generation, "text": "after restore"},
                              "alice")
            assert written["seq"] == "2" and not written["replayed"], written
        finally:
            old.close()
            client.close()
    print("backup restored with fresh generation, reviewed access and intact history", flush=True)


def success(client, method, params, actor=None):
    reply = client.rpc(call(method, params), actor)
    assert "result" in reply, reply
    return reply["result"]


def verify_accounts(client, port):
    """Exercise public account login, device registration and account-scoped rooms."""
    device_a, device_b, device_a2, device_c = (uid(n) for n in (1001, 1002, 1003, 1004))
    password = "correct-horse-battery"
    common = {"password": password, "generation": GENERATION}

    alice = success(client, "account.register", {
        "username": "Alice", "display_name": "爱丽丝", "device_id": device_a,
        "device_name": "Alice 的浏览器", "password": password,
    })
    assert alice["username"] == "alice" and alice["device"] == device_a, alice
    client.tokens["alice_account"] = alice["access_token"]
    initial_rooms = success(client, "conversation.list", {"generation": GENERATION}, "alice_account")
    rooms_by_kind = {item["kind"]: item for item in initial_rooms["conversations"]}
    assert set(rooms_by_kind) == {"self", "system"}, initial_rooms
    self_room = rooms_by_kind["self"]["conversation_id"]
    system_room = rooms_by_kind["system"]["conversation_id"]
    assert rooms_by_kind["system"]["last_seq"] == "1", rooms_by_kind["system"]
    assert rooms_by_kind["self"]["last_seq"] == "0", rooms_by_kind["self"]
    error(client.rpc(call("message.send", {
        "generation": GENERATION, "conversation_id": system_room,
        "client_message_id": uid(1099), "content_type": "text/plain", "text": "forbidden",
    }), "alice_account"), -32004, "not_found_or_forbidden")
    self_sent = success(client, "message.send", {
        "generation": GENERATION, "conversation_id": self_room,
        "client_message_id": uid(1098), "content_type": "text/plain", "text": "写给自己",
    }, "alice_account")
    assert self_sent == {"seq": "1", "replayed": False}, self_sent
    self_again = success(client, "conversation.start", {
        "generation": GENERATION, "account_ids": [alice["account"]],
    }, "alice_account")
    assert self_again["conversation_id"] == self_room and self_again["kind"] == "self", self_again
    error(client.rpc(call("account.register", {
        "username": "alice", "display_name": "冒名者", "device_id": uid(1005),
        "device_name": "Other", "password": password,
    })), -32009, "username_taken")
    login_request = {**common, "username": "alice", "device_id": device_a,
                     "device_name": "Alice 的浏览器", "password": "wrong-password"}
    known = client.rpc(call("account.login", login_request))
    missing = client.rpc(call("account.login", {**login_request, "username": "unregistered"}))
    error(known, -32001, "unauthenticated")
    assert missing == known
    [rejected, _] = client.rpc([call("account.login", login_request, "no-batch"),
                               call("session.info")])
    error(rejected, -32600)
    assert rejected["id"] == "no-batch"
    search_name = "海" * 14 + "%_\\"
    collision = {"username": "atomic_fixture", "display_name": search_name,
                 "device_name": "Fixture", "password": password}
    error(client.rpc(call("account.register", {**collision, "device_id": device_a})), -32001)
    created = success(client, "account.register", {**collision, "device_id": uid(1006)})
    assert created["username"] == "atomic_fixture"

    bob = success(client, "account.register", {
        "username": "bob", "display_name": "鲍勃", "device_id": device_b,
        "device_name": "Bob 的浏览器", "password": password,
    })
    client.tokens["bob_account"] = bob["access_token"]
    third = success(client, "account.register", {
        "username": "charlie", "display_name": "查理", "device_id": device_c,
        "device_name": "Charlie 的浏览器", "password": password,
    })
    client.tokens["charlie_account"] = third["access_token"]

    found = success(client, "account.search", {"generation": GENERATION, "query": "bo"},
                    "alice_account")
    assert [item["username"] for item in found["users"]] == ["bob"], found
    literal = success(client, "account.search", {"generation": GENERATION, "query": search_name},
                      "alice_account")
    assert [item["username"] for item in literal["users"]] == ["atomic_fixture"], literal

    first = success(client, "conversation.start", {
        "generation": GENERATION, "account_ids": [bob["account"]],
    }, "alice_account")
    again = success(client, "conversation.start", {
        "generation": GENERATION, "account_ids": [alice["account"]],
    }, "bob_account")
    direct = first["conversation_id"]
    assert again["conversation_id"] == direct and first["kind"] == "direct", (first, again)
    assert {item["username"] for item in first["members"]} == {"alice", "bob"}, first

    key = uid(1101)
    sent = success(client, "message.send", {
        "generation": GENERATION, "conversation_id": direct,
        "client_message_id": key, "content_type": "text/plain", "text": "账号消息",
    }, "alice_account")
    assert sent == {"seq": "1", "replayed": False}, sent
    page = success(client, "conversation.events", {
        "generation": GENERATION, "conversation_id": direct, "after": "0",
    }, "bob_account")
    event = page["events"][0]
    assert event["account_id"] == alice["account"] and event["username"] == "alice", event
    assert base64.b64decode(event["payload_base64"]) == "账号消息".encode(), event
    status, body = client.request(
        "GET", f"/v1/conversations/{direct}/events?after_seq=0",
        headers={"Authorization": f"Bearer {bob['access_token']}",
                 "LIM-Generation": GENERATION})
    assert status == 200 and alice["account"].encode() in body, (status, body)

    login_a2 = success(client, "account.login", {
        **common, "username": "alice", "device_id": device_a2,
        "device_name": "Alice 的第二台设备",
    })
    assert login_a2["device"] == device_a2 and login_a2["account"] == alice["account"]
    client.tokens["alice_second"] = login_a2["access_token"]
    listing = success(client, "conversation.list", {"generation": GENERATION}, "alice_second")
    assert {item["conversation_id"] for item in listing["conversations"]} == {
        direct, self_room, system_room,
    }, listing
    sys_events = success(client, "conversation.events", {
        "generation": GENERATION, "conversation_id": system_room, "after": "0",
    }, "alice_second")
    assert len(sys_events["events"]) >= 2, sys_events
    self_events = success(client, "conversation.events", {
        "generation": GENERATION, "conversation_id": self_room, "after": "0",
    }, "alice_second")
    assert base64.b64decode(self_events["events"][-1]["payload_base64"]) == "写给自己".encode()

    # Starting a direct chat leaves the address book untouched. Legacy explicit add/remove
    # remains available to callers with existing clients.
    assert success(client, "contact.list", {"generation": GENERATION}, "alice_account") == {
        "contacts": []}
    added = success(client, "contact.add", {
        "generation": GENERATION, "account_id": third["account"],
    }, "alice_account")
    assert added["contact"]["username"] == "charlie", added
    contacts = success(client, "contact.list", {"generation": GENERATION}, "alice_account")
    assert {item["username"] for item in contacts["contacts"]} == {"charlie"}, contacts
    success(client, "contact.remove", {
        "generation": GENERATION, "account_id": third["account"],
    }, "alice_account")
    contacts = success(client, "contact.list", {"generation": GENERATION}, "alice_account")
    assert contacts == {"contacts": []}, contacts

    # Media upload (single + chunked) and authorized Range download.
    alice_headers = {"Authorization": f"Bearer {alice['access_token']}",
                     "LIM-Generation": GENERATION}
    bob_headers = {"Authorization": f"Bearer {bob['access_token']}",
                   "LIM-Generation": GENERATION}
    charlie_headers = {"Authorization": f"Bearer {third['access_token']}",
                       "LIM-Generation": GENERATION}
    status, body = client.request(
        "POST", f"/v1/conversations/{direct}/media", b"hello-image-bytes",
        {**alice_headers, "Content-Type": "image/png", "X-LIM-Filename": "wave.png"})
    assert status == 200, (status, body)
    uploaded = json.loads(body)
    assert uploaded["size"] == len(b"hello-image-bytes") and uploaded["filename"] == "wave.png"
    status, raw = client.request(
        "GET", f"/v1/conversations/{direct}/media/{uploaded['media_id']}", headers=bob_headers)
    assert status == 200 and raw == b"hello-image-bytes", (status, raw)
    status, partial = client.request(
        "GET", f"/v1/conversations/{direct}/media/{uploaded['media_id']}",
        headers={**bob_headers, "Range": "bytes=0-4"})
    assert status == 206 and partial == b"hello", (status, partial)
    assert client.request(
        "GET", f"/v1/conversations/{direct}/media/{uploaded['media_id']}",
        headers=charlie_headers)[0] == 404

    status, svg = client.request(
        "POST", f"/v1/conversations/{direct}/media", b'<svg xmlns="http://www.w3.org/2000/svg"/>',
        {**alice_headers, "Content-Type": "image/svg+xml"})
    assert status == 200, svg
    svg_path = f"/v1/conversations/{direct}/media/{json.loads(svg)['media_id']}"
    assert client.request("GET", svg_path, headers=bob_headers)[0] == 200
    assert client.last_headers["Content-Disposition"] == "attachment"

    status, init_body = client.request(
        "POST", f"/v1/conversations/{direct}/media-uploads",
        json.dumps({"mime_type": "video/mp4", "filename": "clip.mp4"}).encode(),
        {**alice_headers, "Content-Type": "application/json"})
    assert status == 200, (status, init_body)
    initialized = json.loads(init_body)
    assert initialized["resume"] is True
    upload_id = initialized["media_id"]
    progress_path = f"/v1/conversations/{direct}/media-uploads/{upload_id}"
    assert client.request("GET", progress_path, headers=bob_headers)[0] == 404
    part0, part1 = b"A" * 1024, b"B" * 512
    assert client.request(
        "PUT", f"/v1/conversations/{direct}/media-uploads/{upload_id}/chunks/0",
        part0, {**alice_headers, "Content-Type": "application/octet-stream"})[0] == 200
    status, progress = client.request("GET", progress_path, headers=alice_headers)
    assert status == 200 and json.loads(progress) == {"complete": False, "received": [0]}
    assert client.request(
        "PUT", f"/v1/conversations/{direct}/media-uploads/{upload_id}/chunks/1",
        part1, {**alice_headers, "Content-Type": "application/octet-stream"})[0] == 200
    for chunks in (0, -1, 2.0, "2", 2.5):
        assert client.request(
            "POST", f"/v1/conversations/{direct}/media-uploads/{upload_id}/complete",
            json.dumps({"chunks": chunks}).encode(),
            {**alice_headers, "Content-Type": "application/json"})[0] == 400
    status, done_body = client.request(
        "POST", f"/v1/conversations/{direct}/media-uploads/{upload_id}/complete",
        json.dumps({"chunks": 2}).encode(),
        {**alice_headers, "Content-Type": "application/json"})
    assert status == 200 and json.loads(done_body)["size"] == len(part0) + len(part1), (status, done_body)
    status, progress = client.request("GET", progress_path, headers=alice_headers)
    assert status == 200 and json.loads(progress) == {"complete": True, "received": [0, 1]}
    status, combined = client.request(
        "GET", f"/v1/conversations/{direct}/media/{upload_id}", headers=bob_headers)
    assert status == 200 and combined == part0 + part1, (status, len(combined))
    status, cross_chunk = client.request(
        "GET", f"/v1/conversations/{direct}/media/{upload_id}",
        headers={**bob_headers, "Range": "bytes=1022-1025"})
    assert status == 206 and cross_chunk == b"AABB"
    assert client.last_headers["Content-Range"] == "bytes 1022-1025/1536"
    verify_media_budget(client, direct, alice_headers)

    # Regression check: Connection: close must not emit Bad file descriptor warnings.
    short_conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        short_conn.request("GET", "/health/live", headers={"Connection": "close"})
        reply = short_conn.getresponse()
        assert reply.status == 200
        reply.read()
    finally:
        short_conn.close()
    history = success(client, "conversation.events", {
        "generation": GENERATION, "conversation_id": direct, "after": "0",
    }, "alice_second")
    assert history["events"][0]["account_id"] == alice["account"], history

    rotated = success(client, "account.refresh", {
        "refresh_token": login_a2["refresh_token"],
    })
    client.tokens["alice_second_refresh"] = rotated["access_token"]
    assert rotated["refresh_token"] != login_a2["refresh_token"], rotated
    error(client.rpc(call("account.refresh", {
        "refresh_token": login_a2["refresh_token"],
    })), -32001)
    assert success(client, "session.info", {}, "alice_second_refresh")["account"] == alice["account"]
    with WebSocket(port) as session:
        assert session.authenticate(rotated["access_token"])["device"] == device_a2
        success(client, "account.logout", {}, "alice_second_refresh")
        assert session.recv_frame()[0] == 8
    error(client.rpc(call("session.info", {}), "alice_second_refresh"), -32001)

    devices = success(client, "device.list", {"generation": GENERATION}, "alice_account")
    assert {item["device_id"] for item in devices["devices"]} >= {device_a, device_a2}, devices
    success(client, "device.remove", {
        "generation": GENERATION, "device_id": device_a2,
    }, "alice_account")
    error(client.rpc(call("account.refresh", {
        "refresh_token": rotated["refresh_token"],
    })), -32001)

    group = success(client, "conversation.start", {
        "generation": GENERATION, "account_ids": [bob["account"], third["account"]],
        "title": "潮汐群",
    }, "alice_account")
    assert group["kind"] == "group" and group["title"] == "潮汐群", group
    charlie_rooms = success(client, "conversation.list", {
        "generation": GENERATION,
    }, "charlie_account")
    assert group["conversation_id"] in {
        item["conversation_id"] for item in charlie_rooms["conversations"]
    }, charlie_rooms
    verify_contacts(client, port, alice, bob, third, direct)
    login_b2 = success(client, "account.login", {
        **common, "username": "bob", "device_id": uid(1007), "device_name": "Bob 第二台设备",
    })
    verify_calls(client, port, alice, bob, login_b2, third, direct)
    verify_mls(client, port, alice, bob, third, login_b2)
    print("accounts, MLS, refresh, directory inheritance and group chat verified", flush=True)


def rest(client, method, path, token, payload=None, **headers):
    headers = {"Authorization": f"Bearer {token}", "LIM-Generation": GENERATION, **headers}
    body = None
    if payload is not None:
        body = json.dumps(payload, separators=(",", ":")).encode()
        headers["Content-Type"] = "application/json"
    status, response = client.request(method, path, body, headers)
    return status, json.loads(response)


def verify_ice_servers(client, context):
    path = "/v1/rtc/ice-servers"
    before = int(time.time())
    status, ice = rest(client, "GET", path, context["access_token"])
    after = int(time.time())
    assert status == 200 and client.last_headers["Cache-Control"] == "no-store", ice
    stun, turn = ice["ice_servers"]
    ttl = RTC_CONFIG["turn_ttl_seconds"]
    assert ice["ttl_seconds"] == ttl and stun == {"urls": RTC_CONFIG["stun_urls"]}, ice
    assert turn["urls"] == RTC_CONFIG["turn_urls"], turn
    expiry, prefix = turn["username"].split(":")
    assert before + ttl <= int(expiry) <= after + ttl
    assert prefix == context["account"][:8]
    expected = hmac.new(RTC_CONFIG["turn_shared_secret"].encode(), turn["username"].encode(),
                        hashlib.sha1).digest()
    assert base64.b64decode(turn["credential"], validate=True) == expected
    assert client.request("GET", path, headers={"LIM-Generation": GENERATION})[0] == 401
    assert rest(client, "GET", path, TOKENS["operator"])[0] == 401
    assert rest(client, "GET", path, context["access_token"], **{"LIM-Generation": uid(905)})[0] == 409


def verify_contacts(client, port, alice, bob, third, direct):
    common = {"generation": GENERATION}
    to_bob = {**common, "account_id": bob["account"]}
    to_alice = {**common, "account_id": alice["account"]}
    to_third = {**common, "account_id": third["account"]}
    private = {**common, "account_ids": [bob["account"]]}
    defaults = {"direct_policy": "everyone", "call_policy": "contacts_only"}
    assert success(client, "account.prefs.get", common, "bob_account") == defaults
    assert success(client, "account.prefs.set", {**common, "direct_policy": "contacts_only"},
                   "bob_account") == {**defaults, "direct_policy": "contacts_only"}
    error(client.rpc(call("account.prefs.set", {**common, "direct_policy": "nobody"}),
                     "bob_account"), -32602, "invalid_argument")
    for actor in ("alice_account", "charlie_account"):
        error(client.rpc(call("conversation.start", private), actor),
              -32004, "not_found_or_forbidden")
    error(client.rpc(call("contact.update", {**to_bob, "starred": True}), "alice_account"),
          -32004, "not_found_or_forbidden")
    error(client.rpc(call("contact.request.send", {**to_bob, "note": "你" * 54}), "alice_account"),
          -32602)
    error(client.rpc(call("contact.request.send", to_alice), "alice_account"), -32602)

    with WebSocket(port) as alice_ws, WebSocket(port) as bob_ws:
        alice_ws.authenticate(alice["access_token"])
        bob_ws.authenticate(bob["access_token"])
        pending = success(client, "contact.request.send", {**to_bob, "note": "验证附言"},
                          "alice_account")
        assert pending["auto_accepted"] is False and "contact" not in pending
        request = pending["request"]
        assert request == {
            "request_id": request["request_id"],
            "from_account": alice["account"], "from_username": "alice",
            "from_display_name": alice["display_name"],
            "to_account": bob["account"], "to_username": "bob",
            "to_display_name": bob["display_name"], "status": "pending", "note": "验证附言",
            "created_at": request["created_at"], "updated_at": request["created_at"],
        }
        assert request["created_at"] > 0
        bob_ws.recv_json("catalog.changed")
        retry = success(client, "contact.request.send", {**to_bob, "note": "更新"}, "alice_account")
        bob_ws.recv_json("catalog.changed")
        request = retry["request"]
        assert request["request_id"] == pending["request"]["request_id"] and request["note"] == "更新"
        assert success(client, "contact.request.list", common, "bob_account") == {
            "incoming": [request], "outgoing": []}
        assert success(client, "contact.request.list", common, "alice_account") == {
            "incoming": [], "outgoing": [request]}
        error(client.rpc(call("contact.request.respond", {
            **common, "request_id": request["request_id"], "action": "accept",
        }), "alice_account"), -32004, "not_found_or_forbidden")
        mutual = success(client, "contact.request.send", to_alice, "bob_account")
        assert mutual["auto_accepted"] is True and mutual["request"]["status"] == "accepted"
        assert mutual["request"]["request_id"] == request["request_id"]
        assert mutual["contact"]["account"] == alice["account"]
        alice_ws.recv_json("catalog.changed")
        bob_ws.recv_json("catalog.changed")

        request = success(client, "contact.request.send", to_bob, "charlie_account")["request"]
        bob_ws.recv_json("catalog.changed")
        response = {**common, "request_id": request["request_id"]}
        error(client.rpc(call("contact.request.respond", {**response, "action": "cancel"}),
                         "bob_account"), -32602)
        rejected = success(client, "contact.request.respond", {**response, "action": "reject"},
                           "bob_account")
        assert rejected["request"]["status"] == "rejected" and "contact" not in rejected
        bob_ws.recv_json("catalog.changed")
        request = success(client, "contact.request.send", to_bob, "charlie_account")["request"]
        bob_ws.recv_json("catalog.changed")
        assert success(client, "contact.block", to_third, "bob_account") == {"ok": True}
        bob_ws.recv_json("catalog.changed")
        assert success(client, "contact.blocks", common, "bob_account") == {
            "blocks": [{"account": third["account"], "username": "charlie",
                        "display_name": third["display_name"]}]}
        incoming = success(client, "contact.request.list", common, "bob_account")["incoming"]
        assert next(r for r in incoming if r["request_id"] == request["request_id"])["status"] == "canceled"
        error(client.rpc(call("contact.request.send", to_bob), "charlie_account"),
              -32004, "not_found_or_forbidden")
        assert success(client, "contact.unblock", to_third, "bob_account") == {"ok": True}
        bob_ws.recv_json("catalog.changed")

        request = success(client, "contact.request.send", to_bob, "charlie_account")["request"]
        bob_ws.recv_json("catalog.changed")
        accepted = success(client, "contact.request.respond", {
            **common, "request_id": request["request_id"], "action": "accept",
        }, "bob_account")
        assert accepted["request"]["status"] == "accepted"
        assert accepted["contact"]["account"] == third["account"]
        bob_ws.recv_json("catalog.changed")

    for patch in ({"remark": "你" * 17}, {"group_tag": "你" * 11}, {"starred": 1}):
        error(client.rpc(call("contact.update", {**to_bob, **patch}), "alice_account"), -32602)
    entry = success(client, "contact.update", {
        **to_bob, "remark": "你" * 16, "group_tag": "同事", "starred": True,
    }, "alice_account")["contact"]
    assert entry == {"account": bob["account"], "username": "bob",
                     "display_name": bob["display_name"], "remark": "你" * 16, "group_tag": "同事",
                     "starred": True, "updated_at": entry["updated_at"]}
    assert entry["updated_at"] > 0
    assert success(client, "contact.list", common, "alice_account")["contacts"] == [entry]
    updated = success(client, "contact.update", {**to_bob, "remark": "", "starred": False},
                      "alice_account")["contact"]
    assert not updated["starred"] and updated["remark"] == "" and updated["group_tag"] == "同事"
    assert success(client, "conversation.start", private, "alice_account")["conversation_id"] == direct

    assert success(client, "contact.block", to_alice, "bob_account") == {"ok": True}
    for actor, target in (("alice_account", bob), ("bob_account", alice)):
        error(client.rpc(call("conversation.start", {
            **common, "account_ids": [target["account"]],
        }), actor), -32004, "not_found_or_forbidden")
        message = {**common, "conversation_id": direct, "client_message_id": uid(1239),
                   "content_type": "text/plain", "text": "blocked"}
        error(client.rpc(call("message.send", message), actor), -32004, "not_found_or_forbidden")
    status, body = client.request("POST", f"/v1/conversations/{direct}/messages",
                                  pack_record(binary_header(direct, uid(1238)), b"blocked"), {
                                      "Authorization": f"Bearer {alice['access_token']}",
                                      "Content-Type": "application/vnd.lim.record",
                                  })
    assert status == 404 and json.loads(body)["code"] == "not_found_or_forbidden", (status, body)
    assert success(client, "contact.unblock", to_alice, "bob_account") == {"ok": True}
    assert success(client, "contact.blocks", common, "bob_account") == {"blocks": []}
    print("contact RPC, notifications, legacy directory and privacy enforcement verified", flush=True)


def verify_calls(client, port, alice, bob, bob2, third, direct):
    verify_ice_servers(client, alice)
    common = {"generation": GENERATION}
    log_args = {**common, "conversation_id": direct, "after": "0"}
    before = success(client, "conversation.events", log_args, "alice_account")

    def expect(socket, kind, key, **expected):
        frame = socket.recv_json(kind)
        assert frame["v"] == 1 and frame["conversation_id"] == direct and frame["call_id"] == key
        assert all(frame.get(name) == value for name, value in expected.items()), frame

    def invite(socket, key, sdp="v=0\r\ns=offer\r\n"):
        socket.send("call.invite", call_id=key, conversation_id=direct, media="audio", sdp=sdp)

    def prefs(value):
        result = success(client, "account.prefs.set", {**common, "call_policy": value},
                         "bob_account")
        assert result == {"direct_policy": "contacts_only", "call_policy": value}

    with WebSocket(port) as caller:
        caller.authenticate(alice["access_token"])
        key = uid(1300)
        invite(caller, key)
        expect(caller, "call.reject", key, reason="declined")

        with WebSocket(port) as b1, WebSocket(port) as b2, WebSocket(port) as outsider:
            b1.authenticate(bob["access_token"])
            b2.authenticate(bob2["access_token"])
            outsider.authenticate(third["access_token"])
            key = uid(1301)
            fields = {"call_id": key, "conversation_id": direct}
            offer = "v=0\r\ns=offer\r\n" + "a=fixture\r\n" * 1000
            invite(caller, key, offer)
            for receiver in (b1, b2):
                expect(receiver, "call.invite", key, media="audio", sdp=offer,
                       from_account=alice["account"], from_device=alice["device"])
            outsider.send("call.accept", **fields, sdp="intrusion")
            assert outsider.recv_json("error")["call_id"] == key
            outsider.send("ping")
            outsider.recv_json("pong")
            b1.send("call.ringing", **fields, device_id=third["device"])
            expect(caller, "call.ringing", key, device_id=bob["device"])
            b1.send("call.accept", **fields, sdp="v=0\r\ns=answer", device_id=third["device"])
            expect(caller, "call.accept", key, sdp="v=0\r\ns=answer", device_id=bob["device"])
            expect(b2, "call.answered_elsewhere", key, accepted_by_device=bob["device"])
            candidate = {"candidate": "candidate:1 1 UDP 123 192.0.2.1 10000 typ host",
                         "sdpMid": "audio", "sdpMLineIndex": 0, "usernameFragment": None}
            b2.send("call.reject", **fields, reason="busy")
            assert b2.recv_json("error")["call_id"] == key
            b2.send("call.ice", **fields, candidate=candidate)
            assert b2.recv_json("error")["call_id"] == key
            b2.send("ping")
            b2.recv_json("pong")
            caller.send("call.ice", **fields, target_device=bob["device"], candidate=candidate)
            expect(b1, "call.ice", key, candidate=candidate)
            b1.send("call.ice", **fields, target_device=alice["device"], candidate=candidate)
            expect(caller, "call.ice", key, candidate=candidate)
            restart_id = uid(1310)
            b2.send("call.restart_request", **fields, target_device=alice["device"])
            assert b2.recv_json("error")["call_id"] == key
            b1.send("call.restart_request", **fields, target_device=alice["device"])
            expect(caller, "call.restart_request", key)
            caller.send("call.restart_offer", **fields, target_device=bob["device"],
                        restart_id=restart_id, sdp="restart offer")
            expect(b1, "call.restart_offer", key, restart_id=restart_id, sdp="restart offer")
            b1.send("call.restart_answer", **fields, target_device=alice["device"],
                    restart_id=restart_id, sdp="restart answer")
            expect(caller, "call.restart_answer", key, restart_id=restart_id, sdp="restart answer")
            b1.send("call.hangup", **fields, reason="normal")
            expect(caller, "call.hangup", key, reason="normal")
            b2.send("ping")
            b2.recv_json("pong")

            key = uid(1302)
            invite(caller, key)
            for receiver in (b1, b2):
                expect(receiver, "call.invite", key)
            b2.send("call.reject", call_id=key, conversation_id=direct, reason="busy")
            expect(caller, "call.reject", key, reason="busy")
            expect(b1, "call.reject", key, reason="busy")

            prefs("nobody")
            key = uid(1303)
            invite(caller, key)
            expect(caller, "call.reject", key, reason="declined", detail="restricted")
            assert success(client, "contact.remove", {**common, "account_id": alice["account"]},
                           "bob_account") == {"ok": True}
            prefs("contacts_only")
            key = uid(1304)
            invite(caller, key)
            expect(caller, "call.reject", key, reason="declined", detail="restricted")
            for receiver in (b1, b2):
                receiver.send("ping")
                receiver.recv_json("pong")

            prefs("everyone")
            key = uid(1305)
            invite(caller, key)
            for receiver in (b1, b2):
                expect(receiver, "call.invite", key)
            b1.send("call.accept", call_id=key, conversation_id=direct, sdp="answer")
            expect(caller, "call.accept", key, device_id=bob["device"])
            expect(b2, "call.answered_elsewhere", key, accepted_by_device=bob["device"])
            b1.socket.shutdown(socket.SHUT_RDWR)
            expect(caller, "call.hangup", key, reason="failed")

            key = uid(1306)
            invite(caller, key)
            expect(b2, "call.invite", key)
            assert success(client, "contact.block", {**common, "account_id": alice["account"]},
                           "bob_account") == {"ok": True}
            expect(caller, "call.hangup", key, reason="failed")
            expect(b2, "call.hangup", key, reason="failed")
            caller.recv_json("catalog.changed")
            b2.recv_json("catalog.changed")
            key = uid(1307)
            invite(caller, key)
            expect(caller, "call.reject", key, reason="declined", detail="restricted")
            b2.send("ping")
            b2.recv_json("pong")
            assert success(client, "contact.unblock", {**common, "account_id": alice["account"]},
                           "bob_account") == {"ok": True}
            b2.recv_json("catalog.changed")
            assert success(client, "contact.add", {**common, "account_id": alice["account"]},
                           "bob_account")["contact"]["account"] == alice["account"]
            prefs("contacts_only")

            key = uid(1308)
            start = time.monotonic()
            invite(caller, key)
            expect(b2, "call.invite", key)
            caller.socket.settimeout(50)
            expect(caller, "call.hangup", key, reason="timeout")
            assert time.monotonic() - start >= 44
            caller.socket.settimeout(8)
            expect(b2, "call.hangup", key, reason="timeout")

            oversized = json.dumps({"v": 1, "type": "call.invite", "call_id": uid(1309),
                                    "conversation_id": direct, "media": "audio",
                                    "sdp": "x" * (32 * 1024)}).encode()
            caller.socket.sendall(client_frame(oversized))
            assert caller.recv_frame()[0] == 8

    with WebSocket(port) as caller, WebSocket(port) as callee, WebSocket(port) as restored:
        caller.authenticate(alice["access_token"])
        callee.authenticate(bob["access_token"])
        restored.authenticate(bob["access_token"])
        key, token = uid(1320), uid(1321)
        fields = {"call_id": key, "conversation_id": direct}
        invite(caller, key)
        expect(callee, "call.invite", key)
        expect(restored, "call.invite", key)
        callee.send("call.accept", **fields, sdp="answer", resume_token=token)
        expect(caller, "call.accept", key)
        expect(restored, "call.answered_elsewhere", key)
        callee.socket.shutdown(socket.SHUT_RDWR)
        expect(caller, "call.resumed", key, peer_online=False)
        restored.send("call.resume", **fields, resume_token=uid(1322))
        assert restored.recv_json("error")["call_id"] == key
        restored.send("call.resume", **fields, resume_token=token)
        expect(restored, "call.resumed", key, peer_online=True)
        expect(caller, "call.resumed", key, peer_online=True)
        restored.send("call.hangup", **fields, reason="normal")
        expect(caller, "call.hangup", key, reason="normal")

    after = success(client, "conversation.events", log_args, "alice_account")
    assert after["up_to"] == before["up_to"] and after["events"] == before["events"]
    print("RTC credentials, two-device ringing, ICE restart, signaling resume and privacy verified", flush=True)


def verify_media_budget(client, room, headers):
    path = f"/v1/conversations/{room}/media-uploads"
    json_headers = {**headers, "Content-Type": "application/json"}
    status, body = client.request(
        "POST", path, b'{"mime_type":"application/octet-stream","filename":"large.bin"}',
        json_headers)
    assert status == 200, body
    media = json.loads(body)["media_id"]
    chunk_headers = {**headers, "Content-Type": "application/octet-stream"}
    chunk = b"m" * (512 * 1024)
    for index in range(25):
        status, _ = client.request("PUT", f"{path}/{media}/chunks/{index}", chunk, chunk_headers)
        assert status == 200, index
    assert client.request("POST", f"{path}/{media}/complete", b'{"chunks":25}',
                          json_headers)[0] == 200
    download = f"/v1/conversations/{room}/media/{media}"
    status, error_body = client.request("GET", download, headers=headers)
    assert status == 503 and json.loads(error_body)["code"] == "overloaded"
    assert client.last_headers["Retry-After"] == "1"
    # Close a real download while part of its response is still queued for the peer.
    length = 8 * 1024 * 1024
    range_headers = {**headers, "Range": f"bytes=0-{length - 1}"}
    with closing(http.client.HTTPConnection("127.0.0.1", client.connection.port, timeout=5)) as canceled:
        canceled.connect()
        canceled.sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        canceled.sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        canceled.request("GET", download, headers=range_headers)
        with canceled.getresponse() as partial:
            assert partial.status == 206 and partial.read(1) == b"m"
    # Two such responses exceed the shared buffer budget. A new reader must regain it.
    deadline = time.monotonic() + 4
    with closing(Client(client.connection.port)) as reader:
        while True:
            status, body = reader.request("GET", download, headers=range_headers)
            if status != 503 or time.monotonic() >= deadline:
                break
            time.sleep(int(reader.last_headers["Retry-After"]))
    assert status == 206 and len(body) == length, (status, len(body))
    status, body = client.request("GET", download, headers={**headers, "Range": "bytes=-6"})
    assert status == 206 and body == b"mmmmmm"
    assert client.request("GET", "/health/ready")[0] == 200


def verify_websocket(client, port):
    for headers, expected in (
        ({"Origin": "https://untrusted.example"}, 403),
        ({"Sec-WebSocket-Protocol": "another"}, 400),
    ):
        status, _ = client.request("GET", "/v1/ws", headers={
            "Connection": "Upgrade", "Upgrade": "websocket", "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Protocol": "lim.v1",
            **headers,
        })
        assert status == expected, (status, headers)
    with WebSocket(port) as unauth:
        assert unauth.authenticate("f" * 64, expected="error")["code"] == "unauthenticated"
        assert unauth.recv_frame()[0] == 8
    with WebSocket(port) as old:
        assert old.authenticate(TOKENS["alice"], uid(975), "error")["code"] == "recovery_required"
        assert old.recv_frame()[0] == 8
    with WebSocket(port) as idle:
        assert idle.recv_json("error")["code"] == "unauthenticated"
        assert idle.recv_frame()[0] == 8
    with WebSocket(port) as limited:
        for _ in range(2):
            limited.socket.sendall(client_frame(b"probe", 9))
            assert limited.recv_frame() == (10, b"probe")
        assert limited.authenticate(TOKENS["alice"], expected="error")["code"] == "unauthenticated"
        assert limited.recv_frame()[0] == 8

    other = uid(903)
    common = {"generation": GENERATION, "conversation_id": other}
    success(client, "conversation.create", {**common, "profile": "host"}, "operator")
    success(client, "conversation.set_member", {**common, "device_id": ALICE, "active": True},
            "operator")
    with WebSocket(port, "http://localhost:5173", "another, lim.v1") as alice, WebSocket(port) as bob:
        assert alice.authenticate(TOKENS["alice"])["device"] == ALICE
        assert bob.authenticate(TOKENS["bob"])["device"] == BOB
        assert alice.subscribe([other]) == [other]
        assert bob.subscribe([other, ROOM]) == [ROOM]
        bob.send("subscribe", conversations=[uid(8000 + index) for index in range(65)])
        assert bob.recv_json("error")["code"] == "subscription_limit"
        alice.send("ping")
        assert alice.recv_json("pong")["v"] == 1
        bob.socket.sendall(client_frame(b"keepalive", 9))
        assert bob.recv_frame() == (10, b"keepalive")
        success(client, "message.send", {**common, "client_message_id": uid(904),
                "content_type": "text/plain", "text": "isolated"}, "alice")
        hint = alice.recv_json("sync.hint")
        assert hint["up_to"] == "1" and hint["conversation_id"] == other
        assert not select.select([bob.socket], [], [], 0.2)[0]
        alice.send("unsubscribe", conversations=[other])
        alice.send("ping")
        alice.recv_json("pong")
        success(client, "message.send", {**common, "client_message_id": uid(905),
                "content_type": "text/plain", "text": "after unsubscribe"}, "alice")
        assert not select.select([alice.socket], [], [], 0.2)[0]
        success(client, "device.revoke", {"generation": GENERATION, "device_id": BOB}, "operator")
        assert bob.recv_frame()[0] == 8
    with WebSocket(port) as revoked:
        assert revoked.authenticate(TOKENS["bob"], expected="error")["code"] == "device_revoked"
        assert revoked.recv_frame()[0] == 8


def encode_bytes(value):
    return base64.b64encode(value).decode()


def identity_fixture(directory, name, context):
    private = directory / f"{name}.pem"
    transcript = directory / f"{name}.json"
    openssl = os.environ.get("LIM_OPENSSL", "openssl")
    subprocess.run([openssl, "genpkey", "-algorithm", "ED25519", "-out", private], check=True)
    public_der = subprocess.check_output(
        [openssl, "pkey", "-in", private, "-pubout", "-outform", "DER"])
    public = encode_bytes(public_der[-32:])
    expires = int(time.time()) + 3600
    transcript.write_text(json.dumps(["lim.device-certificate.v1", context["account"],
                                      context["device"], public, 1, expires],
                                     separators=(",", ":")), encoding="ascii")
    signature = subprocess.check_output(
        [openssl, "pkeyutl", "-sign", "-inkey", private, "-rawin", "-in", transcript])
    return {"identity_pub_base64": public, "signing_pub_base64": public,
            "cert_base64": encode_bytes(signature), "version": 1, "expires_at": expires}


def verify_mls_calls(port, room, alice, bob, unenrolled):
    fields = {"call_id": uid(1340), "conversation_id": room}
    with WebSocket(port) as caller, WebSocket(port) as winner, WebSocket(port) as second_tab, \
            WebSocket(port) as outside:
        caller.authenticate(alice["access_token"])
        for conn in (winner, second_tab):
            conn.authenticate(bob["access_token"])
        outside.authenticate(unenrolled["access_token"])
        assert outside.subscribe([room, uid(9999), room]) == []
        assert winner.subscribe([uid(9999), room, room]) == [room]
        caller.send("call.invite", **fields, media="audio", sdp="v=0\r\ns=MLS offer")
        for conn in (winner, second_tab):
            assert conn.recv_json("call.invite")["call_id"] == fields["call_id"]
        outside.send("ping")
        outside.recv_json("pong")

        candidate = {"candidate": "candidate:1 1 UDP 123 192.0.2.1 10000 typ host",
                     "sdpMid": "audio"}
        for kind, body in (("ringing", {}), ("accept", {"sdp": "answer"}),
                           ("reject", {"reason": "busy"}), ("ice", {"candidate": candidate}),
                           ("hangup", {"reason": "normal"})):
            winner.send(f"call.{kind}", **fields, target_device=unenrolled["device"], **body)
            assert winner.recv_json("error") == {
                "v": 1, "type": "error", "code": "not_found_or_forbidden", "retryable": False,
                "call_id": fields["call_id"],
            }
        winner.send("call.accept", **fields, target_device="invalid", sdp="answer")
        error = winner.recv_json("error")
        assert error["call_id"] == fields["call_id"] and error["code"] == "invalid_argument"
        winner.send("call.ringing", **fields, target_device=alice["device"])
        assert caller.recv_json("call.ringing")["device_id"] == bob["device"]
        winner.send("call.accept", **fields, target_device=alice["device"], sdp="answer")
        assert caller.recv_json("call.accept")["device_id"] == bob["device"]
        notice = second_tab.recv_json("call.answered_elsewhere")
        assert notice["call_id"] == fields["call_id"] and notice["accepted_by_device"] == bob["device"]

        second_tab.socket.sendall(client_frame(struct.pack("!H", 1000), opcode=8))
        assert second_tab.recv_frame() == (8, struct.pack("!H", 1000))
        caller.send("call.ice", **fields, target_device=unenrolled["device"], candidate=candidate)
        assert caller.recv_json("error")["call_id"] == fields["call_id"]
        caller.send("call.ice", **fields, target_device=bob["device"], candidate=candidate)
        assert winner.recv_json("call.ice")["candidate"] == candidate
        winner.socket.shutdown(socket.SHUT_RDWR)
        assert caller.recv_json("call.hangup")["reason"] == "failed"

    with WebSocket(port) as caller, WebSocket(port) as outside:
        caller.authenticate(alice["access_token"])
        outside.authenticate(unenrolled["access_token"])
        caller.send("call.invite", **fields, media="audio", sdp="no enrolled recipient online")
        rejected = caller.recv_json("call.reject")
        assert (rejected["reason"], rejected.get("detail")) == ("declined", "offline"), rejected
        outside.send("ping")
        outside.recv_json("pong")


def verify_mls_media(client, prefix, author, invitee, unenrolled):
    def headers(token, **extra):
        return {"Authorization": f"Bearer {token}", "LIM-Generation": GENERATION, **extra}

    single = b"\x00\xffsingle opaque attachment"
    mime = {"Content-Type": "application/octet-stream"}
    status, body = client.request("POST", f"{prefix}/media", single, headers(author, **mime))
    assert status == 200, (status, body)
    single_path = f"{prefix}/media/{json.loads(body)['media_id']}"
    assert client.request("GET", single_path, headers=headers(invitee)) == (200, single)
    assert client.request("GET", single_path, headers=headers(unenrolled))[0] == 404

    uploads = f"{prefix}/media-uploads"
    metadata = {"mime_type": "application/octet-stream", "filename": ""}
    assert rest(client, "POST", uploads, unenrolled, metadata)[0] == 404
    status, upload = rest(client, "POST", uploads, author, metadata)
    assert status == 200, (status, upload)
    upload_id = upload["media_id"]
    size = 13 * 1024 * 1024
    chunk_size = 512 * 1024
    count = size // chunk_size
    expected = hashlib.sha256()
    for index in range(count):
        chunk = bytes((index, 255 - index)) * (chunk_size // 2)
        expected.update(chunk)
        assert client.request("PUT", f"{uploads}/{upload_id}/chunks/{index}",
                              chunk, headers(author, **mime))[0] == 200
    assert rest(client, "POST", f"{uploads}/{upload_id}/complete", invitee, {"chunks": count})[0] == 404
    status, done = rest(client, "POST", f"{uploads}/{upload_id}/complete", author, {"chunks": count})
    assert status == 200 and done["size"] == size, (status, done)

    received = hashlib.sha256()
    path = f"{prefix}/media/{upload_id}"
    step = 2 * 1024 * 1024
    for offset in range(0, size, step):
        end = min(offset + step, size) - 1
        status, data = client.request("GET", path, headers=headers(
            invitee, Range=f"bytes={offset}-{end}"))
        assert status == 206 and len(data) == end - offset + 1, (status, len(data))
        assert client.last_headers["Content-Range"] == f"bytes {offset}-{end}/{size}"
        received.update(data)
    assert received.digest() == expected.digest()


def verify_mls(client, port, alice, bob, third, bob2):
    author, invitee, helper = (context["access_token"] for context in (alice, bob, third))
    with TemporaryDirectory() as tmp:
        directory = Path(tmp)
        for name, context in (("alice", alice), ("bob", bob), ("charlie", third)):
            identity = identity_fixture(directory, name, context)
            token = context["access_token"]
            status, _ = rest(client, "POST", "/v1/identity", token,
                             {**identity, "cert_base64": encode_bytes(b"\0" * 64)})
            assert status == 400
            assert rest(client, "POST", "/v1/identity", token, identity) == (200, {"ok": True})
            status, saved = rest(client, "GET", f"/v1/accounts/{context['account']}/identity", author)
            assert status == 200 and saved["account_id"] == context["account"]
            assert saved["identity_pub_base64"] == identity["identity_pub_base64"]
            assert saved["devices"][0]["device_id"] == context["device"]
            assert saved["devices"][0]["signing_pub_base64"] == identity["signing_pub_base64"]

    group_id = uid(1240)
    private = {"client_create_key": uid(1241), "account_ids": [third["account"]],
               "group_instance_id": group_id, "welcomes": [
                   {"device_id": third["device"], "welcome_base64": encode_bytes(b"direct welcome")}]}
    common = {"generation": GENERATION}
    assert success(client, "account.prefs.set", {**common, "direct_policy": "contacts_only"},
                   "charlie_account")["direct_policy"] == "contacts_only"
    assert rest(client, "POST", "/v1/conversations", author, private)[0] == 404
    assert success(client, "account.prefs.set", {**common, "direct_policy": "everyone"},
                   "charlie_account")["direct_policy"] == "everyone"
    status, direct = rest(client, "POST", "/v1/conversations", author, private)
    assert status == 200 and direct["kind"] == "direct" and direct["profile"] == "mls", direct

    to_alice = {**common, "account_id": alice["account"]}
    assert success(client, "contact.block", to_alice, "charlie_account") == {"ok": True}
    assert rest(client, "POST", "/v1/conversations", author, private)[0] == 404
    room_id = direct["conversation_id"]
    header = {**binary_header(room_id, uid(1242), "mls"), "profile": "mls",
              "group_instance_id": group_id, "epoch": "0"}
    record = pack_record(header, b"direct opaque message")
    headers = {"Authorization": f"Bearer {author}", "Content-Type": "application/vnd.lim.record"}
    path = f"/v1/conversations/{room_id}/messages"
    status, body = client.request("POST", path, record, headers)
    assert status == 404 and json.loads(body)["code"] == "not_found_or_forbidden"
    assert success(client, "contact.unblock", to_alice, "charlie_account") == {"ok": True}
    assert client.request("POST", path, record, headers)[0] == 200

    package = {"id": uid(1201), "cipher_suite": 1, "package_base64": encode_bytes(b"keypackage"),
               "expires_at": int(time.time()) + 3600}
    assert rest(client, "POST", "/v1/key-packages", invitee, {"packages": [package]}) == (
        200, {"uploaded": 1, "available": 1})
    claim = {"account_ids": [bob["account"]]}
    claim_path = "/v1/key-packages/claim"
    assert rest(client, "POST", claim_path, author, {"account_ids": [uid(n) for n in range(9)]})[0] == 400
    success(client, "account.prefs.set", {**common, "direct_policy": "contacts_only"},
            "bob_account")
    success(client, "contact.remove", {**common, "account_id": third["account"]}, "bob_account")
    assert rest(client, "POST", claim_path, helper, claim)[0] == 404
    assert success(client, "contact.block", {**common, "account_id": bob["account"]},
                   "alice_account") == {"ok": True}
    assert rest(client, "POST", claim_path, author, claim)[0] == 404
    assert success(client, "contact.unblock", {**common, "account_id": bob["account"]},
                   "alice_account") == {"ok": True}
    assert success(client, "contact.add", to_alice, "bob_account")["contact"]["account"] == alice["account"]
    status, claimed = rest(client, "POST", "/v1/key-packages/claim", author, claim)
    assert status == 200 and claimed["packages"] == [{
        **{key: value for key, value in package.items() if key != "expires_at"},
        "account_id": bob["account"], "device_id": bob["device"],
    }]
    assert rest(client, "POST", "/v1/key-packages/claim", author, claim) == (200, {"packages": []})

    direct_with_bob = {**private, "client_create_key": uid(1243),
                       "group_instance_id": uid(1244), "account_ids": [bob["account"]],
                       "welcomes": [{"device_id": bob["device"],
                                     "welcome_base64": encode_bytes(b"Bob direct welcome")}]}
    status, bob_room = rest(client, "POST", "/v1/conversations", author, direct_with_bob)
    assert status == 200 and bob_room["kind"] == "direct", (status, bob_room)
    verify_mls_calls(port, bob_room["conversation_id"], alice, bob, bob2)

    draft = {"client_create_key": uid(1210), "account_ids": [bob["account"], third["account"]]}
    assert rest(client, "POST", "/v1/conversations", author, {**draft, "profile": "host"})[0] == 400
    assert rest(client, "POST", "/v1/conversations", author, draft)[0] == 400
    group = uid(1211)
    welcome = encode_bytes(b"welcome")
    draft.update(group_instance_id=group, welcomes=[
        {"device_id": context["device"], "welcome_base64": welcome} for context in (bob, third)
    ])
    with WebSocket(port) as subscribed:
        subscribed.authenticate(invitee)
        status, room = rest(client, "POST", "/v1/conversations", author, draft)
        assert status == 200 and room["profile"] == "mls" and room["epoch"] == "0", (status, room)
        assert room["group_instance_id"] == group and room["rekey_required"] is False
        assert room["kind"] == "group" and len(room["members"]) == 3
        assert subscribed.recv_json("catalog.changed")["recovery_generation"] == GENERATION
    assert rest(client, "POST", "/v1/conversations", author, draft) == (200, room)
    assert rest(client, "POST", "/v1/conversations", author,
                {"client_create_key": uid(1212), "profile": "host",
                 "account_ids": [bob["account"]]})[1]["profile"] == "host"
    room_id = room["conversation_id"]
    prefix = f"/v1/conversations/{room_id}"
    verify_mls_media(client, prefix, author, invitee, bob2["access_token"])
    assert rest(client, "GET", f"{prefix}/welcome", invitee) == (
        200, {"welcomes": [
            {"epoch": "0", "join_seq": "0", "group_instance_id": group, "welcome_base64": welcome}]})
    assert rest(client, "GET", f"{prefix}/welcome", author) == (200, {"welcomes": []})
    assert rest(client, "GET", "/v1/sync/catalog", invitee,
                **{"LIM-Generation": uid(1220)})[0] == 409
    status, catalog = rest(client, "GET", "/v1/sync/catalog", invitee)
    assert status == 200 and isinstance(catalog["catalog_cursor"], str)
    assert room_id in {room["conversation_id"] for room in catalog["conversations"]}

    cipher = b"\0\xffMLS opaque message"
    header = {**binary_header(room_id, uid(1221), "mls"), "profile": "mls",
              "group_instance_id": group, "epoch": "0"}
    record = pack_record(header, cipher)
    binary_headers = {"Authorization": f"Bearer {author}", "Content-Type": "application/vnd.lim.record"}
    for invalid in (uid(1220), "not-a-uuid"):
        status, body = client.request("POST", f"{prefix}/messages", record,
                                      {**binary_headers, "LIM-Generation": invalid})
        assert status == 400 and json.loads(body)["code"] == "invalid_argument", (status, body)
    connection = client.connection
    connection.putrequest("POST", f"{prefix}/messages")
    for name, value in binary_headers.items():
        connection.putheader(name, value)
    connection.putheader("Content-Length", str(len(record)))
    connection.putheader("LIM-Generation", GENERATION)
    connection.putheader("lim-generation", GENERATION)
    connection.endheaders(record)
    response = connection.getresponse()
    assert response.status == 400 and json.loads(response.read())["code"] == "invalid_argument"

    for replay in (False, True):
        headers = {**binary_headers, "LIM-Generation": GENERATION} if replay else binary_headers
        status, receipt = client.request("POST", f"{prefix}/messages", record, headers)
        assert status == 200 and json.loads(receipt)["replayed"] is replay
    status, page = client.request("GET", f"{prefix}/events?after_seq=0", headers={
        "Authorization": f"Bearer {invitee}", "LIM-Generation": GENERATION,
    })
    assert status == 200
    [(event, payload)] = unpack_page(page)
    assert payload == cipher and event["profile"] == "mls" and event["epoch"] == "0"
    assert event["username"] == "alice" and event["created_at"] > 0

    control = b"c" * (1024 * 1024)
    commit = {"client_message_id": uid(1222), "group_instance_id": group, "expected_epoch": "0",
              "commit_base64": encode_bytes(control)}
    alternate = {**commit, "client_message_id": uid(1223), "expected_epoch": 0}
    assert rest(client, "POST", f"{prefix}/commits", author, {**commit, "expected_epoch": "00"})[0] == 400

    def send_commit(payload):
        conn = Client(port)
        try:
            return rest(conn, "POST", f"{prefix}/commits", author, payload)
        finally:
            conn.close()

    with ThreadPoolExecutor(max_workers=2) as workers:
        replies = list(workers.map(send_commit, [commit, alternate]))
    assert sorted(code for code, _ in replies) == [200, 409], replies
    for index, (status, result) in enumerate(replies):
        if status == 409:
            assert result["code"] == "epoch_conflict", result
        else:
            assert result == {"seq": "2", "epoch": "1", "replayed": False, "rekey_required": False}
            assert send_commit([commit, alternate][index])[1]["replayed"] is True

    status, page = client.request("GET", f"{prefix}/events?after_seq=1", headers={
        "Authorization": f"Bearer {helper}", "LIM-Generation": GENERATION,
    })
    assert status == 200 and len(page) > len(control)
    [(event, payload)] = unpack_page(page)
    assert payload == control and event["type"] == "event.mls_commit" and event["epoch"] == "0"
    json_page = success(client, "conversation.events",
                        {"generation": GENERATION, "conversation_id": room_id, "after": "1"},
                        "alice_account")
    assert json_page["events"][0]["type"] == "event.mls_commit"

    with WebSocket(port) as bob_ws, WebSocket(port) as alice_ws:
        bob_ws.authenticate(invitee)
        alice_ws.authenticate(author)
        assert alice_ws.subscribe([room_id]) == [room_id]
        success(client, "device.revoke", {"generation": GENERATION, "device_id": bob["device"]},
                "operator")
        assert bob_ws.recv_frame()[0] == 8
        alice_ws.recv_json("catalog.changed")
        success(client, "device.revoke", {"generation": GENERATION, "device_id": third["device"]},
                "operator")
        alice_ws.recv_json("catalog.changed")
        header.update(client_message_id=uid(1224), epoch="1")
        status, reply = client.request("POST", f"{prefix}/messages",
                                       pack_record(header, cipher), binary_headers)
        assert status == 409 and json.loads(reply)["code"] == "rekey_required", reply
        status, rekey = rest(client, "POST", f"{prefix}/commits", author, {
            **commit, "client_message_id": uid(1225), "expected_epoch": 1,
            "commit_base64": encode_bytes(b"remove device and account"),
            "remove_device_ids": [bob["device"]], "remove_account_ids": [bob["account"]],
        })
        assert status == 200 and rekey["epoch"] == "2" and rekey["rekey_required"], rekey
        assert alice_ws.recv_json("sync.hint")["up_to"] == "3"
        alice_ws.recv_json("catalog.changed")
        header["epoch"] = "2"
        status, reply = client.request("POST", f"{prefix}/messages",
                                       pack_record(header, cipher), binary_headers)
        assert status == 409 and json.loads(reply)["code"] == "rekey_required", reply
        status, reply = client.request("POST", f"{prefix}/media", cipher, {
            "Authorization": f"Bearer {author}", "LIM-Generation": GENERATION,
            "Content-Type": "application/octet-stream",
        })
        assert status == 409 and json.loads(reply)["code"] == "rekey_required", reply
        status, rekey = rest(client, "POST", f"{prefix}/commits", author, {
            **commit, "client_message_id": uid(1226), "expected_epoch": 2,
            "commit_base64": encode_bytes(b"remove final revoked device"),
            "remove_device_ids": [third["device"]],
        })
        assert status == 200 and rekey["epoch"] == "3" and not rekey["rekey_required"], rekey
        assert alice_ws.recv_json("sync.hint")["up_to"] == "4"
        alice_ws.recv_json("catalog.changed")
        header["epoch"] = "3"
        assert client.request("POST", f"{prefix}/messages",
                              pack_record(header, cipher), binary_headers)[0] == 200


def binary_header(room, key, content_type="application/octet-stream"):
    return {"v": 1, "type": "message.send", "request_id": "wire-1",
            "recovery_generation": GENERATION, "conversation_id": room,
            "client_message_id": key, "profile": "host", "content_type": content_type}


def pack_record(header, payload):
    encoded = json.dumps(header, separators=(",", ":")).encode()
    return struct.pack("!I", len(encoded)) + encoded + payload


def unpack_page(body):
    result = []
    offset = 0
    while offset < len(body):
        size, header = struct.unpack_from("!II", body, offset)
        end = offset + 4 + size
        start = offset + 8
        assert start + header <= end <= len(body)
        result.append((json.loads(body[start:start + header]), body[start + header:end]))
        offset = end
    return result


def verify_wire(client, port):
    room = uid(901)
    key = uid(902)
    payload = b"\x00\xffraw\x00"
    common = {"generation": GENERATION, "conversation_id": room}
    assert client.rpc(call("conversation.create", {**common, "profile": "host"}),
                      "operator")["result"]["ok"]
    for who in (ALICE, BOB):
        args = {**common, "device_id": who, "active": True}
        assert client.rpc(call("conversation.set_member", args), "operator")["result"]["ok"]
    route = f"/v1/conversations/{room}"
    headers = {"Authorization": f"Bearer {TOKENS['alice']}", "LIM-Generation": GENERATION}
    sender = {**headers, "Content-Type": "application/vnd.lim.record"}
    listener = {**headers, "Authorization": f"Bearer {TOKENS['bob']}"}
    status, empty = client.request("GET", f"{route}/events?after_seq=0", headers=listener)
    assert status == 200 and empty == b""
    assert client.last_headers["LIM-Generation"] == GENERATION
    assert client.last_headers["LIM-Up-To"] == "0"
    assert client.last_headers["Content-Type"] == "application/vnd.lim.events"
    assert client.request("GET", f"{route}/events?after_seq=01", headers=listener)[0] == 400
    assert client.request("GET", f"{route}/events?after_seq=0",
                          headers={"LIM-Generation": GENERATION})[0] == 401

    bad_text = pack_record(binary_header(room, key, "text/plain"), b"\xff")
    assert client.request("POST", f"{route}/messages", bad_text, sender)[0] == 400
    wrong_room = pack_record(binary_header(ROOM, key), payload)
    assert client.request("POST", f"{route}/messages", wrong_room, sender)[0] == 400
    assert client.request("POST", f"{route}/messages", b"\x00", sender)[0] == 400
    oversized = pack_record(binary_header(room, key), b"x" * 65537)
    assert client.request("POST", f"{route}/messages", oversized, sender)[0] == 413
    waiter = Client(port)
    requested = Event()

    def wait_for_change(after):
        waiter.connection.request("GET", f"{route}/wait?after_seq={after}", headers=listener)
        requested.set()
        reply = waiter.connection.getresponse()
        return reply.status, json.loads(reply.read())

    try:
        with ThreadPoolExecutor(max_workers=1) as workers:
            waiting = workers.submit(wait_for_change, 0)
            assert requested.wait(2)
            assert client.request("GET", "/health/live")[0] == 200
            assert not waiting.done()
            send = pack_record(binary_header(room, key), payload)
            status, receipt = client.request("POST", f"{route}/messages", send, sender)
            assert status == 200, (status, receipt)
            assert json.loads(receipt) == {
                "v": 1, "type": "message.accepted", "request_id": "wire-1",
                "recovery_generation": GENERATION, "conversation_id": room,
                "conversation_seq": "1", "replayed": False,
            }
            status, hint = waiting.result(timeout=4)
            assert status == 200 and hint["up_to"] == "1" and hint["type"] == "sync.hint"
    finally:
        waiter.close()

    replay = call("message.send", {**common, "client_message_id": key,
                                  "content_type": "application/octet-stream",
                                  "payload_base64": base64.b64encode(payload).decode()})
    assert client.rpc(replay, "alice")["result"] == {"seq": "1", "replayed": True}
    status, page = client.request("GET", f"{route}/events?after_seq=0&up_to=1", headers=listener)
    assert status == 200, (status, page)
    [(header, body)] = unpack_page(page)
    assert header["conversation_seq"] == "1" and header["device_id"] == ALICE
    assert header["client_message_id"] == key and body == payload

    requested.clear()
    try:
        with ThreadPoolExecutor(max_workers=1) as workers:
            waiting = workers.submit(wait_for_change, 1)
            assert requested.wait(2)
            assert client.request("GET", "/health/live")[0] == 200
            assert not waiting.done()
            assert client.rpc(call("conversation.set_member", {**common, "device_id": BOB,
                                                                "active": False}),
                              "operator")["result"]["ok"]
            status, denied = waiting.result(timeout=4)
            assert status == 404 and denied["code"] == "not_found_or_forbidden"
    finally:
        waiter.close()
    assert client.rpc(call("conversation.expire", {**common, "through": "1"}),
                      "operator")["result"]["ok"]
    status, expired = client.request("GET", f"{route}/wait?after_seq=0", headers=headers)
    assert status == 410 and json.loads(expired)["sequence"] == "1"
    client.connection.timeout = 7
    client.close()
    status, quiet = client.request("GET", f"{route}/wait?after_seq=1", headers=headers)
    assert status == 204 and quiet == b"" and client.last_headers["LIM-Up-To"] == "1"


def verify_ws_db_admission(client, port, hold_database_write):
    overloaded = {"v": 1, "type": "error", "code": "overloaded", "retryable": True}
    with ExitStack() as connections:
        subscribed = connections.enter_context(WebSocket(port))
        subscribed.authenticate(TOKENS["alice"])
        reconnecting = [connections.enter_context(WebSocket(port)) for _ in range(9)]
        writer = Client(port)
        connections.callback(writer.close)
        with hold_database_write():
            write = call("conversation.create", {
                "generation": GENERATION, "conversation_id": uid(1360), "profile": "host",
            })
            writer.connection.request("POST", "/rpc", json.dumps(write).encode(), {
                "Authorization": f"Bearer {TOKENS['operator']}", "Content-Type": "application/json",
            })
            assert client.request("GET", "/health/live")[0] == 200
            for conn in reconnecting:
                conn.send("session.authenticate", token=TOKENS["alice"], generation=GENERATION)
            readable, _, _ = select.select([conn.socket for conn in reconnecting], [], [], 1)
            assert len(readable) == 1, "expected one early authentication rejection"
            rejected = next(conn for conn in reconnecting if conn.socket == readable[0])
            assert rejected.recv_json("error") == overloaded

            subscribed.send("subscribe", conversations=[ROOM])
            assert subscribed.recv_json("error") == overloaded
            call_id = uid(1361)
            subscribed.send("call.invite", call_id=call_id, conversation_id=ROOM,
                            media="audio", sdp="blocked worker")
            assert subscribed.recv_json("error") == {**overloaded, "call_id": call_id}
        reply = writer.connection.getresponse()
        assert reply.status == 200 and json.loads(reply.read())["result"]["ok"]
        for conn in reconnecting:
            if conn is not rejected:
                conn.recv_json("session.ready")
        assert rejected.recv_frame() == (8, struct.pack("!H", 1013))
        assert subscribed.subscribe([ROOM]) == [ROOM]

        # Batch small commands to exhaust the per-connection burst within its refill window.
        invalid = json.dumps({"v": 1, "type": "call.invite", "call_id": call_id}).encode()
        frame = client_frame(invalid)
        observed = set()
        for _ in range(20):
            subscribed.socket.sendall(frame * 8)
            for _ in range(8):
                error = subscribed.recv_json("error")
                assert error["call_id"] == call_id
                observed.add(error["code"])
            if "rate_limited" in observed:
                break
        assert observed == {"invalid_argument", "rate_limited"}


def verify_ws_access_deadline(client, port, execute_sql):
    account = success(client, "account.register", {
        "username": "ws_expiry", "display_name": "WebSocket Expiry", "device_id": uid(1350),
        "device_name": "Expiry Fixture", "password": "correct-horse-battery",
    })
    expiry = int(time.time()) + 3
    execute_sql(f"""
        UPDATE lim_auth_session SET access_expires = {expiry}
        WHERE account = (SELECT id FROM lim_account WHERE username = 'ws_expiry')
    """)
    with WebSocket(port) as dynamic, WebSocket(port) as static:
        dynamic.authenticate(account["access_token"])
        static.authenticate(TOKENS["alice"])
        dynamic.send("ping")
        dynamic.recv_json("pong")
        assert dynamic.recv_json("error") == {
            "v": 1, "type": "error", "code": "unauthenticated", "retryable": False,
        }
        assert int(time.time()) >= expiry
        assert dynamic.recv_frame() == (8, struct.pack("!H", 1008))
        assert dynamic.stream.read(1) == b""
        static.send("ping")
        static.recv_json("pong")
    with WebSocket(port) as expired:
        assert expired.authenticate(account["access_token"], expected="error")["code"] == "unauthenticated"
        assert expired.recv_frame()[0] == 8


def run_server(test, directory, backend, env=None, conninfo=None, *, execute_sql,
               hold_database_write):
    config, env = server_config(directory, backend, env, conninfo, rtc=RTC_CONFIG)
    common = {"generation": GENERATION, "conversation_id": ROOM}
    message = call("message.send", {**common, "client_message_id": KEY,
                                  "content_type": "text/plain", "text": "你好"})
    history = call("conversation.events", {**common, "after": "0"})

    with running_server(test, config, env) as port:
        client = Client(port)
        try:
            assert client.rpc(call("auth.providers", {}))["result"] == {"email": True}
            assert client.request("GET", "/health/live")[0] == 200
            assert client.request("GET", "/health/ready")[0] == 200
            assert client.request("GET", "/rpc")[0] == 405
            assert client.request("POST", "/rpc", b"text")[0] == 415
            assert client.request("POST", "/rpc", headers={"Content-Type": "application/json",
                                                           "Content-Length": "524289"})[0] == 400
            # Cinatra closes the transport after rejecting an oversized request.
            client.close()
            error(client.raw(b"{"), -32700)
            error(client.raw(b'{"jsonrpc":"2.0","method":"session.info","method":"bad"}'), -32700)
            error(client.raw(b"[" * 33 + b"0" + b"]" * 33), -32700)
            error(client.rpc([]), -32600)
            error(client.rpc({"jsonrpc": "1.0", "method": "test", "id": True}), -32600)
            error(client.rpc(call("session.info")), -32001)
            assert client.rpc(call("session.info", request_id=None), "alice") == {
                "jsonrpc": "2.0", "id": None,
                "result": {"account": uid(11), "device": ALICE, "generation": GENERATION},
            }

            create = call("conversation.create", {**common, "profile": "host"})
            error(client.rpc(create, "alice"), -32003)
            error(client.rpc(call("conversation.create", {**common, "profile": "mls"}),
                             "operator"), -32009, "profile_mismatch")
            assert client.rpc(create, "operator")["result"]["ok"]
            error(client.rpc(history, "bob"), -32004, "not_found_or_forbidden")
            for who in (ALICE, BOB):
                args = {**common, "device_id": who, "active": True}
                assert client.rpc(call("conversation.set_member", args), "operator")["result"]["ok"]
            listing = client.rpc(call("conversation.list", {"generation": GENERATION}), "bob")
            assert listing["result"] == {
                "conversations": [{"conversation_id": ROOM, "after": "0",
                                   "last_seq": "0", "read_seq": "0", "profile": "host"}], "next_after": None,
            }
            assert client.rpc(message, "alice")["result"] == {"seq": "1", "replayed": False}
            assert client.rpc(message, "alice")["result"] == {"seq": "1", "replayed": True}
            modified = {**message, "params": {**message["params"], "text": "changed"}}
            error(client.rpc(modified, "alice"), -32009, "idempotency_conflict")
            error(client.rpc(call("conversation.events", {**common, "after": "01"}), "bob"), -32602)

            binary = call("message.send", {**common, "client_message_id": KEY,
                                          "content_type": "application/octet-stream",
                                          "payload_base64": "AP8="})
            for invalid_base64 in ("AP9=", "AP8", "A_8=", "AP8=\n"):
                malformed = {**binary, "params": {**binary["params"],
                                                   "payload_base64": invalid_base64}}
                error(client.rpc(malformed, "bob"), -32602)
            del binary["id"]
            assert client.rpc([binary], "bob") is None
            requests = [history, {"jsonrpc": "2.0", "method": "unknown"}, 0,
                        call("unknown", request_id=42)]
            page, invalid, unknown = client.rpc(requests, "alice")
            error(invalid, -32600)
            error(unknown, -32601)
            assert unknown["id"] == 42 and invalid["id"] is None
            assert [base64.b64decode(event["payload_base64"]) for event in
                    page["result"]["events"]] == ["你好".encode(), b"\0\xff"]
            assert page["result"]["up_to"] == page["result"]["next_after"] == "2"
            assert client.rpc(call("conversation.expire", {**common, "through": "1"}),
                              "operator")["result"]["ok"]
            error(client.rpc(message, "alice"), -32009, "idempotency_expired")
            error(client.rpc(history, "alice"), -32010, "cursor_expired")
            verify_wire(client, port)
            verify_websocket(client, port)
            verify_ws_db_admission(client, port, hold_database_write)
            verify_accounts(client, port)
            alice_token = client.tokens["alice_account"]
            verify_ws_access_deadline(client, port, execute_sql)
            assert client.rpc(call("device.revoke", {"generation": GENERATION, "device_id": BOB}),
                              "operator")["result"]["ok"]
        finally:
            client.close()

    pending = None
    socket_pending = None
    try:
        with running_server(test, config, env) as port:
            client = Client(port)
            try:
                error(client.rpc(call("session.info"), "bob"), -32001, "device_revoked")
                page = client.rpc(call("conversation.events", {**common, "after": "1"}), "alice")
                assert page["result"]["events"][0]["payload_base64"] == "AP8="
                assert page["result"]["next_after"] == "2"
                socket_pending = WebSocket(port)
                socket_pending.authenticate(TOKENS["alice"])
                assert socket_pending.subscribe([ROOM]) == [ROOM]
                pending = Client(port)
                pending.connection.request(
                    "GET", f"/v1/conversations/{ROOM}/wait?after_seq=2",
                    headers={"Authorization": f"Bearer {TOKENS['alice']}",
                             "LIM-Generation": GENERATION})
                assert client.request("GET", "/health/live")[0] == 200
            finally:
                client.close()
        opcode, payload = socket_pending.recv_frame()
        assert opcode == 8 and payload == struct.pack("!H", 1001)
    finally:
        if pending:
            pending.close()
        if socket_pending:
            socket_pending.close()

    verify_login_methods(test, config, env)
    verify_passkeys(test, config, env, execute_sql)
    verify_limits(test, config, env, alice_token)
    print("HTTP RPC, WS, binary events, wait, durable replay and restart verified", flush=True)


def verify_passkeys(executable, config, env, execute_sql):
    origin = "http://localhost:5173"
    options = json.loads(config.read_text())
    options.update(passkey_origin=origin, rate_limit={"auth": 128})
    passkey_config = config.with_name("passkeys.json")
    passkey_config.write_text(json.dumps(options))
    rp_hash = hashlib.sha256(b"localhost").digest()
    device = {"device_id": uid(7800), "device_name": "Passkey fixture"}

    with TemporaryDirectory() as temporary:
        private_key = Path(temporary) / "passkey.pem"
        subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout",
                        "-out", private_key], check=True, timeout=10)
        public_key = subprocess.check_output(["openssl", "pkey", "-in", private_key,
                                              "-pubout", "-outform", "DER"], timeout=10)
        assert public_key[-65] == 4
        cose_key = bytes.fromhex("a5010203262001215820") + public_key[-64:-32]
        cose_key += bytes.fromhex("225820") + public_key[-32:]
        credential = b"lim-es256-fixture-credential"
        algorithm = -7

        def client_data(request, operation, **overrides):
            return json.dumps({"type": "webauthn." + operation, "challenge": request["challenge"],
                               "origin": origin, "crossOrigin": False, **overrides}).encode()

        def register(request, *, flags=0x45, rp=rp_hash, **overrides):
            data = rp + struct.pack("!BI", flags, 0) + bytes(16)
            data += struct.pack("!H", len(credential)) + credential + cose_key
            return {"operation": "register", **device, "algorithm": algorithm,
                    "credential_id_base64": encode_bytes(credential),
                    "client_data_base64": encode_bytes(client_data(request, "create", **overrides)),
                    "authenticator_data_base64": encode_bytes(data)}

        def assertion(request, counter, *, flags=0x05, rp=rp_hash, **overrides):
            data = rp + struct.pack("!BI", flags, counter)
            client = client_data(request, "get", **overrides)
            signed = data + hashlib.sha256(client).digest()
            signature = subprocess.check_output(["openssl", "dgst", "-sha256", "-sign", private_key],
                                                input=signed, timeout=10)
            return {"operation": "login", **device,
                    "credential_id_base64": encode_bytes(credential),
                    "client_data_base64": encode_bytes(client),
                    "authenticator_data_base64": encode_bytes(data),
                    "signature_base64": encode_bytes(signature),
                    "user_id_base64": handle}

        with running_server(executable, passkey_config, env) as port, closing(Client(port)) as client:
            def begin(operation):
                return success(client, "account.passkey.begin", {"operation": operation})

            def finish(params):
                return client.rpc(call("account.passkey.finish", params))

            assert success(client, "auth.providers", {})["passkey_origin"] == origin
            request = begin("register")
            assert request["rp_id"] == "localhost"
            handle = request["user_id_base64"]
            error(finish(register(request, origin="https://elsewhere.example")), -32001)
            error(finish(register(request, crossOrigin=True)), -32001)
            error(finish(register(request, rp=bytes(32))), -32001)
            error(finish(register(request, flags=0x41)), -32001)
            error(finish(register(begin("login"))), -32001, "login_ticket_expired")
            error(finish({**register(request), "credential_id_base64": encode_bytes(b"wrong")}), -32001)
            signup = finish(register(request))["result"]
            assert signup["username"] == request["username"]
            assert signup["account"].replace("-", "") == base64.b64decode(handle).hex()
            client.tokens["passkey"] = signup["access_token"]
            rooms = success(client, "conversation.list", {"generation": GENERATION}, "passkey")
            assert {room["kind"] for room in rooms["conversations"]} == {"self", "system"}
            error(finish(register(request)), -32001, "login_ticket_expired")
            error(finish(register(begin("register"))), -32009, "identity_in_use")

            request = begin("login")
            proof = assertion(request, 1)
            error(finish({**proof, "signature_base64": encode_bytes(b"bad signature")}), -32001)
            error(finish({**proof, "user_id_base64": encode_bytes(bytes(16))}), -32001)
            error(finish(assertion(request, 1, flags=1)), -32001)
            error(finish(assertion(request, 1, rp=bytes(32))), -32001)
            error(finish(assertion(request, 1, topOrigin=origin)), -32001)
            error(finish(assertion(begin("register"), 1)), -32001, "login_ticket_expired")
            login = finish(proof)["result"]
            assert (login["account"], login["device"]) == (signup["account"], signup["device"])
            error(finish(proof), -32001, "login_ticket_expired")
            error(finish(assertion(begin("login"), 1)), -32001)
            expired = assertion(begin("login"), 2)
            execute_sql("UPDATE lim_passkey_challenge SET expires = 0")
            error(finish(expired), -32001, "login_ticket_expired")

        with running_server(executable, passkey_config, env) as port, closing(Client(port)) as client:
            proof = {**assertion(begin("login"), 2), "device_id": uid(7801)}
            def attempt(_):
                with closing(Client(port)) as contender:
                    return contender.rpc(call("account.passkey.finish", proof))

            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(attempt, range(2)))
            accepted = [reply["result"] for reply in results if "result" in reply]
            assert len(accepted) == 1 and accepted[0]["account"] == signup["account"], results
            assert accepted[0]["device"] == uid(7801)
            error(next(reply for reply in results if "error" in reply), -32001, "login_ticket_expired")

            private_key = Path(temporary) / "passkey-rsa.pem"
            subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt",
                            "rsa_keygen_bits:2048", "-out", private_key],
                           check=True, timeout=10, stderr=subprocess.DEVNULL)
            modulus = subprocess.check_output(["openssl", "rsa", "-in", private_key,
                                               "-noout", "-modulus"], timeout=10, text=True)
            cose_key = bytes.fromhex("a401030339010020590100" + modulus.strip().split("=")[1]
                                     + "2143010001")
            credential = b"lim-rs256-fixture-credential"
            algorithm = -257
            device = {**device, "device_id": uid(7802)}
            request = begin("register")
            handle = request["user_id_base64"]
            synced = finish(register(request, flags=0x4D))["result"]
            error(finish(assertion(begin("login"), 5)), -32001)
            for counter in (5, 3):
                login = finish(assertion(begin("login"), counter, flags=0x1D))["result"]
                assert login["account"] == synced["account"]
    print("Passkey signup, signed login, device reuse, restart, validation and one-use challenges verified",
          flush=True)


def verify_login_methods(executable, config, env):
    public = "http://127.0.0.1:8789"
    verifier = "p" * 64
    with github_provider(public + "/auth/github/callback") as (origin, issue):
        options = json.loads(config.read_text())
        options["github"] = {"origin": origin, "public_origin": public, "client_id": "lim-test"}
        auth_config = config.with_name("logins.json")
        auth_config.write_text(json.dumps(options))
        with running_server(executable, auth_config, {**env, "LIM_GITHUB_CLIENT_SECRET": "fixture-secret"}) as port:
            client = Client(port)
            def rpc(method, params, actor=None):
                return client.rpc(call(method, params), actor)

            def proof(subject, handle="alias_owner"):
                body = {"code": issue(subject, handle, challenge(verifier)), "verifier": verifier}
                status, data = client.request("POST", "/v1/auth/github/exchange", json.dumps(body),
                                              {"Content-Type": "application/json"})
                assert status == 200, (status, data)
                return json.loads(data)

            try:
                public_settings = rpc("auth.providers", {})["result"]
                assert public_settings == {"email": True, "github": {"client_id": "lim-test",
                    "authorize_url": origin + "/login/oauth/authorize", "redirect_uri": public + "/auth/github/callback"}}
                device = {"device_id": uid(7600), "device_name": "browser"}
                creds = {"username": "alias_owner", "display_name": "Owner", "password": "test-password",
                         "email": "Owner+Lim@Example.Test", **device}
                owner = rpc("account.register", creds)["result"]
                client.tokens["owner"] = owner["access_token"]
                error(rpc("account.register", {**creds, "username": "email_busy", "device_id": uid(7601)}), -32009, "email_taken")
                error(rpc("account.login", {**creds, "username": "owner+lim@example.test", "password": "wrong-password"}), -32001)
                access = rpc("account.password.prove", {"username": "OWNER+LIM@example.test", "password": creds["password"]})["result"]
                assert access["username"] == owner["username"]
                args = {"ticket": access["ticket"], **device}
                assert rpc("account.ticket.login", args)["result"]["device"] == owner["device"]
                error(rpc("account.ticket.login", args), -32001, "login_ticket_expired")
                generation = {"generation": GENERATION}
                assert rpc("account.logins", generation, "owner")["result"]["email"] == "owner+lim@example.test"
                error(rpc("account.logins", generation, "alice"), -32004)
                assert rpc("account.email.set", {**generation, "email": "new@example.test"}, "owner")["result"]["email"] == "new@example.test"
                error(rpc("account.login", {**creds, "username": "owner+lim@example.test"}), -32001)
                assert rpc("account.login", {**creds, "username": "NEW@example.test"})["result"]["account"] == owner["account"]
                denied = {"code": issue(7001, "alias_owner", challenge("a" * 64)), "verifier": verifier}
                rejected, _ = client.request("POST", "/v1/auth/github/exchange", json.dumps(denied),
                                             {"Content-Type": "application/json"})
                assert rejected == 401
                fresh = proof(7001)
                assert fresh["username"] == ""
                args = {"ticket": fresh["ticket"], "username": "alias_owner", **device, "device_id": uid(7602)}
                error(rpc("account.ticket.login", args), -32009, "username_taken")
                other = rpc("account.ticket.login", {**args, "username": "tide_github"})["result"]
                assert other["account"] != owner["account"]
                client.tokens["oauth"] = other["access_token"]
                error(rpc("account.github.unlink", generation, "oauth"), -32602)
                again = proof(7001, "renamed-handle")
                assert again["username"] == "tide_github"
                assert rpc("account.ticket.login", {**device, "device_id": other["device"], "ticket": again["ticket"]})["result"]["account"] == other["account"]
                error(rpc("account.github.link", {**generation, "ticket": proof(7001)["ticket"]}, "owner"), -32009, "identity_in_use")
                assert rpc("account.github.link", {**generation, "ticket": proof(7002)["ticket"]}, "owner")["result"]["github_handle"] == "alias_owner"
                assert proof(7002)["username"] == "alias_owner"
                assert rpc("account.github.unlink", generation, "owner")["result"]["github_handle"] == ""
                assert proof(7002)["username"] == ""
                room = next(r for r in rpc("conversation.list", generation, "owner")["result"]["conversations"] if r["kind"] == "system")
                cursor = {**generation, "conversation_id": room["conversation_id"]}
                assert rpc("conversation.read", {**cursor, "through": room["last_seq"]}, "owner")["result"]["read_seq"] == room["last_seq"]
                assert rpc("conversation.read", {**cursor, "through": "0"}, "owner")["result"]["read_seq"] == room["last_seq"]
                error(rpc("conversation.read", {**cursor, "through": str(int(room["last_seq"]) + 1)}, "owner"), -32602)
                error(rpc("conversation.read", {**cursor, "through": "0"}, "oauth"), -32004)
                second = rpc("account.login", {**creds, "device_id": uid(7603)})["result"]
                client.tokens["other_device"] = second["access_token"]
                same = next(r for r in rpc("conversation.list", generation, "other_device")["result"]["conversations"] if r["kind"] == "system")
                assert same["read_seq"] == room["last_seq"]
            finally:
                client.close()
    print("email and GitHub identity, one-use tickets, binding and cross-device read cursor verified", flush=True)


def verify_limits(executable, config, env, other_token):
    options = json.loads(config.read_text(encoding="utf-8"))
    limits = config.with_name("limits.json")
    for invalid in (-1, 65536, 7400.0, 1.25, "0", True):
        limits.write_text(json.dumps({**options, "port": invalid}), encoding="utf-8")
        process = subprocess.run([executable, "--config", limits], env=env,
                                 capture_output=True, text=True, timeout=5)
        assert process.returncode == 1 and "port must be an integer" in process.stderr
    limits.write_text(json.dumps({
        **options, "rate_limit": {"auth": 1, "claims": 1},
        "allowed_origins": ["https://lim.example"],
    }), encoding="utf-8")
    with running_server(executable, limits, env) as port:
        with WebSocket(port, "https://lim.example"):
            pass
        client = Client(port)
        try:
            request = call("account.refresh", {"refresh_token": "ff" * 32})
            error(client.rpc(request), -32001)
            status, body = client.request("POST", "/rpc", json.dumps(request).encode(),
                                          {"Content-Type": "application/json"})
            assert status == 429 and client.last_headers["Retry-After"] == "1"
            error(json.loads(body), -32029, "rate_limited")
            claim = {"account_ids": [uid(9876)]}
            path = "/v1/key-packages/claim"
            status, _ = rest(client, "POST", path, TOKENS["alice"], claim)
            assert status == 200
            status, limit = rest(client, "POST", path, TOKENS["alice"], claim,
                                 **{"LIM-Request-Id": "claim-2"})
            assert status == 429 and client.last_headers["Retry-After"] == "1"
            assert limit == {"code": "rate_limited", "request_id": "claim-2", "retryable": True}
            assert rest(client, "POST", path, other_token, claim) == (200, {"packages": []})
            assert client.request("GET", "/health/ready")[0] == 200
        finally:
            client.close()
