"""Verify Native gRPC and gRPC-Web against the same disposable event log."""

import argparse
import base64
from contextlib import ExitStack, closing
import gzip
import json
from pathlib import Path
import struct
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from uuid import UUID

from run_server import ALICE, GENERATION, ROOM, TOKENS, Client, call, running_server, server_config, uid
from run_storage import postgres_database

PROTO = Path(__file__).resolve().parents[2] / "apps" / "server" / "grpc" / "lim_rpc.proto"


def load_proto(directory):
    from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

    descriptor = directory / "lim_rpc.desc"
    subprocess.run(["protoc", "-I", PROTO.parent, f"--descriptor_set_out={descriptor}", PROTO], check=True)
    files = descriptor_pb2.FileDescriptorSet.FromString(descriptor.read_bytes())
    [schema] = files.file
    pool = descriptor_pool.DescriptorPool()
    compiled = pool.Add(schema)
    messages = {name: message_factory.GetMessageClass(message) for name, message in compiled.message_types_by_name.items()}
    constants = {value.name: value.number for value in compiled.enum_types_by_name["Content"].values}
    return SimpleNamespace(**messages, **constants)


def web_call(client, method, request, reply, *, compression=False, token=TOKENS["alice"]):
    data = request.SerializeToString()
    headers = {"Content-Type": "application/grpc-web+proto", "X-Grpc-Web": "1"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if compression:
        headers["grpc-accept-encoding"] = "gzip"
    status, body = client.request("POST", f"/lim.rpc.v1.Chat/{method}",
                                  struct.pack("!BI", 0, len(data)) + data, headers)
    assert status == 200, (status, body)
    assert client.last_headers["Content-Type"] == "application/grpc-web+proto"
    offset = 0
    trailers = None
    while offset < len(body):
        flag, length = struct.unpack_from("!BI", body, offset)
        frame = body[offset + 5:offset + 5 + length]
        assert len(frame) == length and trailers is None
        if flag == 0x80:
            trailers = dict(line.split(": ", 1) for line in frame.decode().splitlines())
        else:
            assert flag in (0, 1)
            if flag == 1:
                assert client.last_headers["grpc-encoding"] == "gzip"
                frame = gzip.decompress(frame)
            reply.ParseFromString(frame)
        offset += 5 + length
    assert trailers and "grpc-status" in trailers
    return trailers, len(body)


def verify(executable, workspace, backend, env=None, conninfo=None):
    proto = load_proto(workspace)
    config, env = server_config(workspace, backend, env, conninfo)
    with running_server(executable, config, env, with_grpc=True) as (http, grpc):
        with closing(Client(http)) as client:
            room = {"generation": GENERATION, "conversation_id": ROOM}
            assert client.rpc(call("conversation.create", {**room, "profile": "host"}), "operator")["result"]["ok"]
            assert client.rpc(call("conversation.set_member", {**room, "device_id": ALICE,
                "active": True}), "operator")["result"]["ok"]
            generation, conversation, key = map(lambda value: UUID(value).bytes, (GENERATION, ROOM, uid(30001)))
            payload = b"grpc fixture " * 2048
            send = proto.SendRequest(generation=generation, conversation=conversation, client_message_id=key,
                                     content=proto.CONTENT_TEXT, payload=payload)
            receipt = proto.SendReply()
            assert web_call(client, "SendMessage", send, receipt)[0] == {"grpc-status": "0"}
            assert receipt.sequence == 1 and not receipt.replayed and receipt.conversation == conversation

            encoded = lambda value: base64.b64encode(value).decode()
            def native(method, args):
                return json.loads(subprocess.check_output([
                    "grpcurl", "-plaintext", "-max-time", "5", "-import-path", PROTO.parent, "-proto", PROTO.name,
                    "-H", f"authorization: Bearer {TOKENS['alice']}", "-d", json.dumps(args),
                    f"127.0.0.1:{grpc}", f"lim.rpc.v1.Chat/{method}",
                ], text=True))

            request = {"generation": encoded(generation), "conversation": encoded(conversation)}
            replay = native("SendMessage", {**request, "clientMessageId": encoded(key), "content": "CONTENT_TEXT",
                                            "payload": encoded(payload)})
            assert replay["sequence"] == "1" and replay["replayed"]
            assert native("ReadEvents", request)["events"][0]["payload"] == encoded(payload)
            assert native("ListConversations", {"generation": request["generation"]})["conversations"][0]["id"] == request["conversation"]
            read = proto.ReadRequest(generation=generation, conversation=conversation, up_to=1)
            uncompressed = proto.ReadReply()
            status, clear_bytes = web_call(client, "ReadEvents", read, uncompressed)
            assert status == {"grpc-status": "0"} and uncompressed.events[0].payload == payload
            compressed = proto.ReadReply()
            status, gzip_bytes = web_call(client, "ReadEvents", read, compressed, compression=True)
            assert status == {"grpc-status": "0"} and compressed == uncompressed and gzip_bytes < clear_bytes
            assert web_call(client, "ReadEvents", read, proto.ReadReply(), token=None)[0]["lim-code"] == "unauthenticated"
            assert web_call(client, "ReadEvents", read, proto.ReadReply(), token=TOKENS["bob"])[0]["lim-code"] == "not_found_or_forbidden"
            send.payload = b"different"
            assert web_call(client, "SendMessage", send, proto.SendReply())[0]["lim-code"] == "idempotency_conflict"
            client.rpc(call("conversation.expire", {**room, "through": "1"}), "operator")
            expired = web_call(client, "ReadEvents", read, proto.ReadReply())[0]
            assert expired["lim-code"] == "cursor_expired" and expired["lim-sequence"] == "1"
            print(f"{backend}: Native and Web methods, shared replay, ACL, cursor expiry and gzip verified")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("server", type=lambda path: Path(path).resolve())
    parser.add_argument("--backend", choices=("sqlite", "postgresql"), required=True)
    args = parser.parse_args()
    with ExitStack() as stack:
        workspace = Path(stack.enter_context(TemporaryDirectory(prefix="lim-grpc-", dir="/tmp")))
        options = stack.enter_context(postgres_database(workspace))[:2] if args.backend == "postgresql" else ()
        verify(args.server, workspace, args.backend, *options)
