"""Tests for the dynamic gRPC client and the /api/grpc/* + /api/yaml-to-json endpoints.

Run with: .venv/bin/python -m pytest -q tests/   (pytest is a dev-only dependency)
"""

from __future__ import annotations

import asyncio
import json
import socket
from concurrent import futures

import grpc
import pytest
from fastapi.testclient import TestClient
from google.protobuf import message_factory
from grpc_reflection.v1alpha import reflection

from yosman.grpc_client import (
    DescribePayload,
    InvokePayload,
    ProtoFile,
    compile_proto_files,
    describe,
    invoke,
)
from yosman.server import app

PROTO = """
syntax = "proto3";
package demo.v1;

import "google/protobuf/timestamp.proto";

enum Mood {
  MOOD_UNSPECIFIED = 0;
  HAPPY = 1;
}

message Person {
  string name = 1;
  int32 age = 2;
}

message HelloRequest {
  string name = 1;
  Person person = 2;
  Mood mood = 3;
  repeated string tags = 4;
  map<string, int32> scores = 5;
  google.protobuf.Timestamp at = 6;
  int64 big = 7;
}

message HelloReply {
  string message = 1;
  int32 count = 2;
}

service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
  rpc StreamHellos (HelloRequest) returns (stream HelloReply);
  rpc CollectHellos (stream HelloRequest) returns (HelloReply);
  rpc Chat (stream HelloRequest) returns (stream HelloReply);
}
"""

FILES = [ProtoFile(name="demo/greeter.proto", content=PROTO)]


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture(scope="module")
def server():
    pool = compile_proto_files(FILES)
    req_cls = message_factory.GetMessageClass(pool.FindMessageTypeByName("demo.v1.HelloRequest"))
    rep_cls = message_factory.GetMessageClass(pool.FindMessageTypeByName("demo.v1.HelloReply"))

    def say_hello(request, context):
        if request.name == "missing":
            context.abort(grpc.StatusCode.NOT_FOUND, "no such person")
        meta = dict(context.invocation_metadata())
        context.send_initial_metadata((("x-echo", meta.get("x-token", "")),))
        context.set_trailing_metadata((("x-trailer", "done"),))
        return rep_cls(message=f"Hello {request.name} ({request.person.name}, {len(request.tags)} tags)", count=1)

    def stream_hellos(request, context):
        for i in range(3):
            yield rep_cls(message=f"Hello {request.name} #{i}", count=i)

    def collect_hellos(request_iterator, context):
        names = [r.name for r in request_iterator]
        return rep_cls(message=",".join(names), count=len(names))

    def chat(request_iterator, context):
        for r in request_iterator:
            yield rep_cls(message=f"echo {r.name}")

    def handler(fn, kind):
        args = dict(request_deserializer=req_cls.FromString, response_serializer=rep_cls.SerializeToString)
        return getattr(grpc, f"{kind}_rpc_method_handler")(fn, **args)

    generic = grpc.method_handlers_generic_handler(
        "demo.v1.Greeter",
        {
            "SayHello": handler(say_hello, "unary_unary"),
            "StreamHellos": handler(stream_hellos, "unary_stream"),
            "CollectHellos": handler(collect_hellos, "stream_unary"),
            "Chat": handler(chat, "stream_stream"),
        },
    )
    srv = grpc.server(futures.ThreadPoolExecutor(max_workers=4))
    srv.add_generic_rpc_handlers((generic,))
    reflection.enable_server_reflection(("demo.v1.Greeter", reflection.SERVICE_NAME), srv, pool=pool)
    port = _free_port()
    srv.add_insecure_port(f"127.0.0.1:{port}")
    srv.start()
    yield f"127.0.0.1:{port}"
    srv.stop(None)


def run(coro):
    return asyncio.run(coro)


@pytest.mark.parametrize("use_reflection", [True, False])
def test_describe(server, use_reflection):
    payload = DescribePayload(
        target=server if use_reflection else "",
        use_reflection=use_reflection,
        proto_files=[] if use_reflection else FILES,
    )
    result = run(describe(payload))
    assert result.ok, result.error
    assert [s.name for s in result.services] == ["demo.v1.Greeter"]
    methods = {m.name: m for m in result.services[0].methods}
    assert set(methods) == {"SayHello", "StreamHellos", "CollectHellos", "Chat"}
    hello = methods["SayHello"]
    assert hello.full_name == "/demo.v1.Greeter/SayHello"
    assert not hello.client_streaming and not hello.server_streaming
    assert methods["Chat"].client_streaming and methods["Chat"].server_streaming
    template = json.loads(hello.input_template)
    assert template["name"] == ""
    assert template["person"] == {"name": "", "age": 0}
    assert template["mood"] == "MOOD_UNSPECIFIED"
    assert template["tags"] == [""]
    assert template["scores"] == {"key": 0}
    assert template["at"].endswith("Z")
    assert template["big"] == "0"


@pytest.mark.parametrize("use_reflection", [True, False])
def test_invoke_unary(server, use_reflection):
    payload = InvokePayload(
        target=server,
        use_reflection=use_reflection,
        proto_files=[] if use_reflection else FILES,
        service="demo.v1.Greeter",
        method="SayHello",
        metadata={"X-Token": "abc"},
        message=json.dumps({"name": "Ada", "person": {"name": "Lovelace"}, "tags": ["a", "b"]}),
    )
    result = run(invoke(payload))
    assert result.ok, result.error
    assert result.status_code == 0 and result.status_name == "OK"
    body = json.loads(result.response)
    assert body["message"] == "Hello Ada (Lovelace, 2 tags)"
    assert body["count"] == 1
    assert result.messages == 1
    assert ["x-echo", "abc"] in result.headers
    assert ["x-trailer", "done"] in result.trailers
    assert result.size == len(result.response.encode())


def test_invoke_server_streaming(server):
    result = run(invoke(InvokePayload(target=server, service="demo.v1.Greeter", method="StreamHellos",
                                      message='{"name": "Bo"}')))
    assert result.ok, result.error
    body = json.loads(result.response)
    assert [m["message"] for m in body] == ["Hello Bo #0", "Hello Bo #1", "Hello Bo #2"]
    assert body[0]["count"] == 0  # default values are printed
    assert result.messages == 3


def test_invoke_client_streaming(server):
    result = run(invoke(InvokePayload(target=server, service="demo.v1.Greeter", method="CollectHellos",
                                      message='[{"name": "a"}, {"name": "b"}, {"name": "c"}]')))
    assert result.ok, result.error
    assert json.loads(result.response) == {"message": "a,b,c", "count": 3}

    single = run(invoke(InvokePayload(target=server, service="demo.v1.Greeter", method="CollectHellos",
                                      message='{"name": "solo"}')))
    assert json.loads(single.response)["message"] == "solo"


def test_invoke_bidi(server):
    result = run(invoke(InvokePayload(target=server, service="demo.v1.Greeter", method="Chat",
                                      message='[{"name": "x"}, {"name": "y"}]')))
    assert result.ok, result.error
    assert [m["message"] for m in json.loads(result.response)] == ["echo x", "echo y"]


def test_invoke_non_ok_status(server):
    result = run(invoke(InvokePayload(target=server, service="demo.v1.Greeter", method="SayHello",
                                      message='{"name": "missing"}')))
    assert result.ok
    assert result.error is None
    assert result.status_code == 5 and result.status_name == "NOT_FOUND"
    assert result.status_details == "no such person"


def test_invoke_bad_json(server):
    result = run(invoke(InvokePayload(target=server, service="demo.v1.Greeter", method="SayHello",
                                      message="{name: }")))
    assert not result.ok
    assert result.error.startswith("Message is not valid JSON")


def test_invoke_wrong_field(server):
    result = run(invoke(InvokePayload(target=server, service="demo.v1.Greeter", method="SayHello",
                                      message='{"nope": 1}')))
    assert not result.ok
    assert "demo.v1.HelloRequest" in result.error


def test_invoke_unreachable():
    result = run(invoke(InvokePayload(target=f"127.0.0.1:{_free_port()}", use_reflection=False,
                                      proto_files=FILES, service="demo.v1.Greeter", method="SayHello",
                                      timeout=3)))
    assert not result.ok
    assert result.error


def test_bad_proto():
    result = run(describe(DescribePayload(use_reflection=False,
                                          proto_files=[ProtoFile(name="bad.proto", content="syntax = \"proto3\"; message {")])))
    assert not result.ok
    assert "Could not compile" in result.error
    assert "bad.proto" in result.error


def test_endpoints(server):
    client = TestClient(app)
    described = client.post("/api/grpc/describe", json={"target": server, "use_reflection": True}).json()
    assert described["ok"] and described["services"][0]["name"] == "demo.v1.Greeter"

    invoked = client.post("/api/grpc/invoke", json={
        "target": server, "use_reflection": True, "service": "demo.v1.Greeter",
        "method": "SayHello", "message": '{"name": "Api"}', "metadata": {"x-token": "t"},
    }).json()
    assert invoked["ok"] and invoked["status_name"] == "OK"
    assert json.loads(invoked["response"])["message"].startswith("Hello Api")
    assert set(invoked) >= {"status_code", "status_details", "messages", "headers", "trailers", "time_ms", "size", "error"}

    failed = client.post("/api/grpc/describe", json={"target": "", "use_reflection": True}).json()
    assert failed["ok"] is False and failed["error"]


def test_yaml_to_json():
    client = TestClient(app)
    ok = client.post("/api/yaml-to-json", json={"text": "openapi: 3.0.0\ninfo:\n  title: Demo\n  version: '1'\ndate: 2024-01-02\n"}).json()
    assert ok == {"ok": True, "data": {"openapi": "3.0.0", "info": {"title": "Demo", "version": "1"}, "date": "2024-01-02"}, "error": None}
    bad = client.post("/api/yaml-to-json", json={"text": "a: [1, 2"}).json()
    assert bad["ok"] is False and bad["error"].startswith("Invalid YAML")
    scalar = client.post("/api/yaml-to-json", json={"text": "just a string"}).json()
    assert scalar["ok"] is False
