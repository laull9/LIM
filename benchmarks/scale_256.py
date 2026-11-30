"""Exercise 256 lim.v1 subscribers with paced host traffic and event-page reads."""

import argparse
import asyncio
import hashlib
import json
import math
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests" / "integration"))
from run_server import (GENERATION, Client, binary_header, client_frame, pack_record,
                        running_server, server_config, success, uid, unpack_page, verify_upgrade,
                        websocket_request)
from run_storage import postgres_database

CLIENTS = 256
PAYLOAD = b"m" * 1024


def setup(directory, backend, env, conninfo):
    devices = []
    tokens = []
    for index in range(CLIENTS):
        token = os.urandom(32).hex()
        tokens.append(token)
        devices.append({"account": uid(1000 + index), "device": uid(2000 + index),
                        "credential": uid(3000 + index),
                        "token_sha256": hashlib.sha256(token.encode()).hexdigest()})
    config, env = server_config(directory, backend, env, conninfo, devices=devices,
                                rate_limit={"writes": 4096})
    return config, env, devices, tokens


def fixtures(port, devices):
    rooms = []
    client = Client(port)
    try:
        start = 0
        for index, size in enumerate([2, 6] * 32):
            room = uid(4000 + index)
            members = list(range(start, start + size))
            args = {"conversation_id": room, "generation": GENERATION}
            success(client, "conversation.create", {**args, "profile": "host"}, "operator")
            for member in members if 0 in members else [0, *members]:
                success(client, "conversation.set_member",
                        {**args, "device_id": devices[member]["device"], "active": True},
                        "operator")
            rooms.append((room, members))
            start += size
    finally:
        client.close()
    assert start == CLIENTS
    return rooms


class WebSocket:
    def __init__(self, reader, writer):
        self.reader = reader
        self.writer = writer

    @classmethod
    async def connect(cls, port, token, rooms, slow=False):
        if slow:
            peer = socket.socket()
            try:
                peer.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
                peer.setblocking(False)
                await asyncio.get_running_loop().sock_connect(peer, ("127.0.0.1", port))
                reader, writer = await asyncio.open_connection(sock=peer, limit=2048)
            except BaseException:
                peer.close()
                raise
        else:
            reader, writer = await asyncio.open_connection("127.0.0.1", port, limit=8 * 1024)
        ws = cls(reader, writer)
        try:
            writer.write(websocket_request(port))
            verify_upgrade(await reader.readuntil(b"\r\n\r\n"))
            challenge = await ws.json("session.challenge")
            assert challenge["expires_in"] == 5 and len(challenge["nonce"]) == 64
            await ws.send("session.authenticate", token=token, generation=GENERATION)
            await ws.json("session.ready")
            await ws.send("subscribe", conversations=rooms)
            assert (await ws.json("subscribed"))["conversations"] == rooms
            return ws
        except BaseException:
            writer.close()
            await writer.wait_closed()
            raise

    async def frame(self):
        flags, size = await self.reader.readexactly(2)
        assert flags & 0x80 and not size & 0x80
        if size in (126, 127):
            size, = struct.unpack("!H" if size == 126 else "!Q",
                                  await self.reader.readexactly(2 if size == 126 else 8))
        return flags & 0xf, await self.reader.readexactly(size)

    async def json(self, kind):
        opcode, payload = await self.frame()
        assert opcode == 1, (opcode, kind)
        result = json.loads(payload)
        assert result["type"] == kind, result
        return result

    async def send(self, kind, **fields):
        self.writer.write(client_frame(json.dumps({"v": 1, "type": kind, **fields}).encode()))
        await self.writer.drain()

    async def close(self):
        self.writer.close()
        await self.writer.wait_closed()


class Http:
    def __init__(self, port, token):
        self.port = port
        self.token = token
        self.writer = None

    async def request(self, method, path, body=b""):
        if self.writer is None:
            self.reader, self.writer = await asyncio.open_connection("127.0.0.1", self.port)
        headers = [f"{method} {path} HTTP/1.1", f"Host: 127.0.0.1:{self.port}",
                   f"Authorization: Bearer {self.token}", f"LIM-Generation: {GENERATION}"]
        if body:
            headers += ["Content-Type: application/vnd.lim.record", f"Content-Length: {len(body)}"]
        self.writer.write(("\r\n".join(headers) + "\r\n\r\n").encode() + body)
        await self.writer.drain()
        response = (await self.reader.readuntil(b"\r\n\r\n")).split(b"\r\n")
        status = int(response[0].split()[1])
        fields = dict(line.split(b": ", 1) for line in response[1:] if b": " in line)
        payload = await self.reader.readexactly(int(fields[b"Content-Length"]))
        return status, payload

    async def close(self):
        if self.writer is not None:
            self.writer.close()
            await self.writer.wait_closed()


def rss_kib(pid):
    if sys.platform.startswith("linux"):
        for line in Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines():
            if line.startswith("Rss:"):
                return int(line.split()[1])
        raise RuntimeError("RSS absent from smaps_rollup")
    return int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)], text=True))


def percentiles(samples):
    ordered = sorted(samples)
    return {"n": len(samples), **{
        f"p{percentile}_ms": round(1000 * ordered[math.ceil(len(ordered) * percentile / 100) - 1], 3)
        if ordered else None for percentile in (50, 95, 99)
    }}


async def sample(port, pid, rooms, tokens, duration, rate):
    loop = asyncio.get_running_loop()
    sent_at = {}
    submit = []
    hints = []
    pulls = []
    failures = []
    successful = 0
    delivered = 0
    expected = 0
    pending = 0
    sockets = []
    readers = []
    keepalives = []
    slow = None
    writes = {}
    expected_seq = dict.fromkeys((room for room, _ in rooms), 0)
    room_by_client = {index: room for room, members in rooms for index in members}
    rss_before = await asyncio.to_thread(rss_kib, pid)
    rss = []
    connected_rss = 0
    connected_elapsed = 0
    slow_close = None
    slow_closed_at = None
    slow_probe = None

    async def watch_memory():
        while True:
            rss.append(await asyncio.to_thread(rss_kib, pid))
            await asyncio.sleep(1)

    async def keepalive(ws):
        while True:
            await asyncio.sleep(20)
            await ws.send("ping")

    async def receive(index, ws):
        nonlocal delivered, pending
        room = room_by_client[index]
        transfer = Http(port, tokens[index])
        after = 0
        try:
            while True:
                opcode, payload = await ws.frame()
                seen = loop.time()
                assert opcode == 1, (index, opcode)
                notice = json.loads(payload)
                if notice["type"] == "pong":
                    continue
                assert notice["type"] == "sync.hint" and notice["conversation_id"] == room, notice
                assert notice["recovery_generation"] == GENERATION
                upper = int(notice["up_to"])
                assert upper >= after, notice
                if upper == after:
                    continue
                hints.append(seen - sent_at[room, upper])
                while after < upper:
                    path = f"/v1/conversations/{room}/events?after_seq={after}&up_to={upper}"
                    status, body = await transfer.request("GET", path)
                    assert status == 200, (status, body)
                    entries = unpack_page(body)
                    assert entries
                    for header, body in entries:
                        seq = int(header["conversation_seq"])
                        assert header["conversation_id"] == room and seq == after + 1
                        assert body == PAYLOAD
                        pulls.append(loop.time() - sent_at[room, seq])
                        after = seq
                        delivered += 1
                        pending -= 1
        except asyncio.CancelledError:
            raise
        except Exception as error:
            failures.append(f"reader {index}: {error!r}")
        finally:
            await transfer.close()

    async def wait_for_slow_close():
        try:
            while True:
                opcode, payload = await slow.frame()
                if opcode == 8:
                    return int.from_bytes(payload[:2], "big") if len(payload) >= 2 else "closed"
                assert opcode == 1
        except (asyncio.IncompleteReadError, ConnectionResetError):
            return "transport_closed"

    async def observe_slow_close(started):
        # First drain only after a sustained pause, while healthy clients are still active.
        await asyncio.sleep(45)
        reason = await wait_for_slow_close()
        return reason, round(loop.time() - started, 2)

    memory = asyncio.create_task(watch_memory())
    try:
        start = loop.time()
        for base in range(0, CLIENTS, 32):
            group = await asyncio.gather(*(
                WebSocket.connect(port, tokens[index], [room_by_client[index]])
                for index in range(base, base + 32)
            ), return_exceptions=True)
            sockets.extend(ws for ws in group if isinstance(ws, WebSocket))
            if len(sockets) != base + 32:
                raise RuntimeError(f"WebSocket authentication failed: {group}")
        slow = await WebSocket.connect(port, tokens[0], [room for room, _ in rooms], slow=True)
        connected_elapsed = loop.time() - start
        connected_rss = await asyncio.to_thread(rss_kib, pid)
        readers = [asyncio.create_task(receive(index, ws)) for index, ws in enumerate(sockets)]
        keepalives = [asyncio.create_task(keepalive(ws)) for ws in sockets]
        start = loop.time()
        if duration >= 61:
            slow_probe = asyncio.create_task(observe_slow_close(start))
        for index in range(round(duration * rate)):
            await asyncio.sleep(max(0, start + index / rate - loop.time()))
            room, members = rooms[index % len(rooms)]
            expected_seq[room] += 1
            seq = expected_seq[room]
            expected += len(members)
            pending += len(members)
            sender = members[0]
            if sender not in writes:
                writes[sender] = Http(port, tokens[sender])
            header = binary_header(room, uid(100000 + index))
            packet = pack_record(header, PAYLOAD)
            sent_at[room, seq] = loop.time()
            try:
                async with asyncio.timeout(4):
                    status, body = await writes[sender].request(
                        "POST", f"/v1/conversations/{room}/messages", packet)
                assert status == 200, (status, body)
                result = json.loads(body)
                assert result["conversation_seq"] == str(seq) and not result["replayed"], result
                submit.append(loop.time() - sent_at[room, seq])
                successful += 1
            except Exception as error:
                failures.append(f"write {index}: {error!r}")
                break
        elapsed = loop.time() - start
        async with asyncio.timeout(5):
            while pending and not failures:
                await asyncio.sleep(0.01)
        # The extra socket left its receive stream untouched during the paced workload.
        # Runs over 60 s also verify the idle close while healthy peers send heartbeats.
        if slow_probe:
            try:
                async with asyncio.timeout(5):
                    slow_close, slow_closed_at = await slow_probe
            except TimeoutError:
                failures.append("slow reader did not close during the workload")
    finally:
        tasks = [memory, *keepalives, *readers]
        if slow_probe:
            tasks.append(slow_probe)
        for task in tasks:
            task.cancel()
        results = await asyncio.gather(*tasks, return_exceptions=True)
        failures += [repr(error) for error in results
                     if isinstance(error, Exception) and not isinstance(error, asyncio.CancelledError)]
        await asyncio.gather(*(ws.close() for ws in sockets), *(http.close() for http in writes.values()),
                             *([slow.close()] if slow else []), return_exceptions=True)

    return {
        "healthy_websockets": len(sockets), "slow_websockets": int(slow is not None),
        "ws_connected_ms": round(connected_elapsed * 1000, 1), "slow_close": slow_close,
        "slow_close_observed_s": slow_closed_at,
        "elapsed_s": round(elapsed, 2), "payload_bytes": len(PAYLOAD), "target_msg_per_s": rate,
        "commit_success": successful, "commit_failure": round(duration * rate) - successful,
        "hints_received": len(hints), "events_delivered": delivered,
        "events_missing": expected - delivered, "failures": failures[:10],
        "rss_kib": {"before": rss_before, "connected": connected_rss,
                    "peak": max([rss_before, connected_rss, *rss]), "samples": len(rss)},
        "submit": percentiles(submit), "hint": percentiles(hints), "pull": percentiles(pulls),
    }


def run(args, directory, env=None, conninfo=None):
    config, env, devices, tokens = setup(directory, args.backend, env, conninfo)
    with running_server(args.server, config, env, with_pid=True) as (port, pid):
        rooms = fixtures(port, devices)
        result = asyncio.run(sample(port, pid, rooms, tokens, args.duration, args.rate))
        print(json.dumps({"backend": args.backend, **result}, indent=2), flush=True)
        return not (result["commit_failure"] or result["events_missing"] or result["failures"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", type=Path, required=True, help="Release lim-server executable")
    parser.add_argument("--backend", required=True, choices=("sqlite", "postgresql"))
    parser.add_argument("--duration", type=float, default=65)
    parser.add_argument("--rate", type=float, default=20, help="messages per second")
    args = parser.parse_args()
    args.server = args.server.resolve()
    if not args.server.is_file() or args.duration < 1 or args.rate <= 0:
        parser.error("a server binary, duration >= 1 s and positive rate are required")
    with TemporaryDirectory(prefix="lim256-") as path:
        directory = Path(path)
        if args.backend == "sqlite":
            succeeded = run(args, directory)
        else:
            pg = directory / "pg"
            pg.mkdir()
            with postgres_database(pg) as (env, conninfo, _):
                succeeded = run(args, directory, env, conninfo)
    return 0 if succeeded else 1


if __name__ == "__main__":
    sys.exit(main())
