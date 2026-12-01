"""Dynamic gRPC client: describe services and invoke methods without generated stubs.

Descriptors come either from server reflection or from user-supplied .proto
files compiled at runtime with grpc_tools.protoc. Messages are converted to and
from JSON with google.protobuf.json_format.
"""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import time
from pathlib import Path, PurePosixPath
from typing import Any, Iterable

import grpc
from google.protobuf import descriptor_pb2, descriptor_pool, json_format, message_factory
from google.protobuf.descriptor import Descriptor, FieldDescriptor, MethodDescriptor
from pydantic import BaseModel, Field

REFLECTION_PREFIX = "grpc.reflection."
MAX_TEMPLATE_DEPTH = 4


class ProtoFile(BaseModel):
    name: str
    content: str = ""


class GrpcBase(BaseModel):
    target: str = ""
    tls: bool = False
    # gRPC cannot skip certificate verification without custom root certs; this
    # flag is accepted for symmetry with HTTP requests but TLS is always verified.
    verify: bool = True
    metadata: dict[str, str] = Field(default_factory=dict)
    use_reflection: bool = True
    proto_files: list[ProtoFile] = Field(default_factory=list)
    timeout: float = 10.0


class DescribePayload(GrpcBase):
    pass


class InvokePayload(GrpcBase):
    service: str = ""
    method: str = ""
    message: str = "{}"
    timeout: float = 30.0


class GrpcMethodInfo(BaseModel):
    name: str
    full_name: str
    client_streaming: bool
    server_streaming: bool
    input_type: str
    output_type: str
    input_template: str


class GrpcServiceInfo(BaseModel):
    name: str
    methods: list[GrpcMethodInfo] = Field(default_factory=list)


class DescribeResult(BaseModel):
    ok: bool
    error: str | None = None
    services: list[GrpcServiceInfo] = Field(default_factory=list)


class InvokeResult(BaseModel):
    ok: bool
    status_code: int | None = None
    status_name: str | None = None
    status_details: str = ""
    response: str = ""
    messages: int = 0
    headers: list[list[str]] = Field(default_factory=list)
    trailers: list[list[str]] = Field(default_factory=list)
    time_ms: float = 0.0
    size: int = 0
    error: str | None = None


class GrpcError(Exception):
    """A user-facing failure (bad input, descriptor problem, transport error)."""


# --------------------------------------------------------------------------- #
# Channels and metadata
# --------------------------------------------------------------------------- #


def _metadata(raw: dict[str, str]) -> list[tuple[str, str]]:
    items = []
    for key, value in (raw or {}).items():
        key = str(key or "").strip().lower()
        if not key:
            continue
        items.append((key, str(value if value is not None else "")))
    return items


def _normalize_target(target: str) -> str:
    target = (target or "").strip()
    for prefix in ("grpc://", "http://", "grpcs://", "https://"):
        if target.lower().startswith(prefix):
            target = target[len(prefix):]
            break
    return target.rstrip("/")


def _open_channel(payload: GrpcBase) -> grpc.Channel:
    target = _normalize_target(payload.target)
    if not target:
        raise GrpcError("Enter a server address, for example localhost:50051")
    if payload.tls:
        return grpc.secure_channel(target, grpc.ssl_channel_credentials())
    return grpc.insecure_channel(target)


class _MetadataInterceptor(grpc.StreamStreamClientInterceptor):
    """Adds metadata and a deadline to the reflection stream."""

    def __init__(self, metadata: list[tuple[str, str]], timeout: float):
        self._metadata = metadata
        self._timeout = timeout

    def intercept_stream_stream(self, continuation, client_call_details, request_iterator):
        details = _CallDetails(
            client_call_details.method,
            client_call_details.timeout if client_call_details.timeout is not None else self._timeout,
            list(client_call_details.metadata or []) + self._metadata,
            client_call_details.credentials,
            getattr(client_call_details, "wait_for_ready", None),
            getattr(client_call_details, "compression", None),
        )
        return continuation(details, request_iterator)


class _CallDetails(grpc.ClientCallDetails):
    def __init__(self, method, timeout, metadata, credentials, wait_for_ready, compression):
        self.method = method
        self.timeout = timeout
        self.metadata = metadata
        self.credentials = credentials
        self.wait_for_ready = wait_for_ready
        self.compression = compression


# --------------------------------------------------------------------------- #
# Descriptor sources
# --------------------------------------------------------------------------- #


def _well_known_include() -> str:
    import grpc_tools

    return str(Path(grpc_tools.__file__).resolve().parent / "_proto")


def _safe_relative(name: str, index: int) -> str:
    parts = [p for p in PurePosixPath(str(name or "").replace("\\", "/")).parts if p not in ("", ".", "..", "/")]
    rel = "/".join(parts) or f"file_{index}.proto"
    if not rel.endswith(".proto"):
        rel += ".proto"
    return rel


def compile_proto_files(files: list[ProtoFile]) -> descriptor_pool.DescriptorPool:
    from grpc_tools import protoc

    if not files:
        raise GrpcError("Add at least one .proto file, or turn on server reflection")
    with tempfile.TemporaryDirectory(prefix="yosman-proto-") as tmp:
        root = Path(tmp) / "src"
        root.mkdir()
        names = []
        for index, item in enumerate(files):
            rel = _safe_relative(item.name, index)
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(item.content or "", encoding="utf-8")
            names.append(rel)
        out = Path(tmp) / "set.pb"
        args = [
            "protoc",
            f"--proto_path={root}",
            f"--proto_path={_well_known_include()}",
            "--include_imports",
            f"--descriptor_set_out={out}",
            *names,
        ]
        code, stderr = _run_protoc(protoc, args)
        if code != 0 or not out.exists():
            message = stderr.strip().replace(str(root) + os.sep, "").replace(str(root) + "/", "")
            raise GrpcError(f"Could not compile .proto files: {message or f'protoc exited with {code}'}")
        file_set = descriptor_pb2.FileDescriptorSet.FromString(out.read_bytes())
    pool = descriptor_pool.DescriptorPool()
    for file_proto in file_set.file:
        try:
            pool.Add(file_proto)
        except TypeError as exc:  # duplicate/conflicting definitions
            raise GrpcError(f"Could not load {file_proto.name}: {exc}") from exc
    return pool


def _run_protoc(protoc, args: list[str]) -> tuple[int, str]:
    """protoc writes errors straight to fd 2, so capture at the file-descriptor level."""
    with tempfile.TemporaryFile(mode="w+b") as capture:
        saved = os.dup(2)
        try:
            os.dup2(capture.fileno(), 2)
            code = protoc.main(args)
        finally:
            os.dup2(saved, 2)
            os.close(saved)
        capture.seek(0)
        return code, capture.read().decode("utf-8", "replace")


class _Source:
    """A descriptor pool plus the service names it should expose."""

    def __init__(self, pool: descriptor_pool.DescriptorPool, services: list[str], channel: grpc.Channel | None):
        self.pool = pool
        self.services = services
        self.channel = channel

    def close(self) -> None:
        if self.channel is not None:
            self.channel.close()


def _file_services(pool: descriptor_pool.DescriptorPool, files: Iterable[str]) -> list[str]:
    names = []
    for file_name in files:
        try:
            fd = pool.FindFileByName(file_name)
        except KeyError:
            continue
        names.extend(service.full_name for service in fd.services_by_name.values())
    return names


def _open_source(payload: GrpcBase, need_channel: bool) -> _Source:
    if payload.use_reflection:
        from grpc_reflection.v1alpha.proto_reflection_descriptor_database import (
            ProtoReflectionDescriptorDatabase,
        )

        channel = _open_channel(payload)
        try:
            reflected = grpc.intercept_channel(
                channel, _MetadataInterceptor(_metadata(payload.metadata), payload.timeout or 10.0)
            )
            database = ProtoReflectionDescriptorDatabase(reflected)
            try:
                services = list(database.get_services())
            except grpc.RpcError as exc:
                raise GrpcError(f"Server reflection failed: {_rpc_error_text(exc)}") from exc
            pool = descriptor_pool.DescriptorPool(database)
            return _Source(pool, services, channel)
        except Exception:
            channel.close()
            raise
    pool = compile_proto_files(payload.proto_files)
    names = [_safe_relative(f.name, i) for i, f in enumerate(payload.proto_files)]
    services = _file_services(pool, names)
    channel = _open_channel(payload) if need_channel else None
    return _Source(pool, services, channel)


def _rpc_error_text(exc: grpc.RpcError) -> str:
    code = exc.code() if hasattr(exc, "code") else None
    details = exc.details() if hasattr(exc, "details") else str(exc)
    if code is not None:
        return f"{code.name}: {details}"
    return str(details or exc)


# --------------------------------------------------------------------------- #
# Templates
# --------------------------------------------------------------------------- #

_WELL_KNOWN = {
    "google.protobuf.Timestamp": lambda: "1970-01-01T00:00:00Z",
    "google.protobuf.Duration": lambda: "1s",
    "google.protobuf.Struct": lambda: {},
    "google.protobuf.Value": lambda: None,
    "google.protobuf.ListValue": lambda: [],
    "google.protobuf.Empty": lambda: {},
    "google.protobuf.FieldMask": lambda: "",
    "google.protobuf.Any": lambda: {"@type": ""},
    "google.protobuf.StringValue": lambda: "",
    "google.protobuf.BytesValue": lambda: "",
    "google.protobuf.BoolValue": lambda: False,
    "google.protobuf.DoubleValue": lambda: 0,
    "google.protobuf.FloatValue": lambda: 0,
    "google.protobuf.Int32Value": lambda: 0,
    "google.protobuf.UInt32Value": lambda: 0,
    "google.protobuf.Int64Value": lambda: "0",
    "google.protobuf.UInt64Value": lambda: "0",
}

_INT64_TYPES = {
    FieldDescriptor.TYPE_INT64,
    FieldDescriptor.TYPE_UINT64,
    FieldDescriptor.TYPE_SINT64,
    FieldDescriptor.TYPE_FIXED64,
    FieldDescriptor.TYPE_SFIXED64,
}


def _is_repeated(field: FieldDescriptor) -> bool:
    is_repeated = getattr(field, "is_repeated", None)
    if is_repeated is not None:
        return bool(is_repeated() if callable(is_repeated) else is_repeated)
    return field.label == FieldDescriptor.LABEL_REPEATED


def _scalar_example(field: FieldDescriptor, depth: int, stack: tuple[str, ...]) -> Any:
    if field.type == FieldDescriptor.TYPE_MESSAGE:
        return _message_example(field.message_type, depth + 1, stack)
    if field.type == FieldDescriptor.TYPE_ENUM:
        values = field.enum_type.values
        return values[0].name if values else 0
    if field.type == FieldDescriptor.TYPE_BOOL:
        return False
    if field.type == FieldDescriptor.TYPE_STRING:
        return ""
    if field.type == FieldDescriptor.TYPE_BYTES:
        return ""
    if field.type in _INT64_TYPES:
        return "0"
    return 0


def _message_example(desc: Descriptor, depth: int = 0, stack: tuple[str, ...] = ()) -> Any:
    if desc.full_name in _WELL_KNOWN:
        return _WELL_KNOWN[desc.full_name]()
    if depth > MAX_TEMPLATE_DEPTH or desc.full_name in stack:
        return {}
    stack = stack + (desc.full_name,)
    result: dict[str, Any] = {}
    for field in desc.fields:
        name = field.json_name or field.name
        if field.message_type is not None and field.message_type.GetOptions().map_entry:
            key_field = field.message_type.fields_by_name["key"]
            value_field = field.message_type.fields_by_name["value"]
            key = "key" if key_field.type == FieldDescriptor.TYPE_STRING else str(_scalar_example(key_field, depth, stack))
            result[name] = {key: _scalar_example(value_field, depth, stack)}
        elif _is_repeated(field):
            item = _scalar_example(field, depth, stack)
            result[name] = [item] if item != {} or field.type != FieldDescriptor.TYPE_MESSAGE else []
        else:
            result[name] = _scalar_example(field, depth, stack)
    return result


def message_template(desc: Descriptor) -> str:
    return json.dumps(_message_example(desc), indent=2)


# --------------------------------------------------------------------------- #
# Describe
# --------------------------------------------------------------------------- #


def _method_info(method: MethodDescriptor) -> GrpcMethodInfo:
    return GrpcMethodInfo(
        name=method.name,
        full_name=f"/{method.containing_service.full_name}/{method.name}",
        client_streaming=bool(method.client_streaming),
        server_streaming=bool(method.server_streaming),
        input_type=method.input_type.full_name,
        output_type=method.output_type.full_name,
        input_template=message_template(method.input_type),
    )


def _describe_sync(payload: DescribePayload) -> DescribeResult:
    source = _open_source(payload, need_channel=False)
    try:
        services = []
        for name in source.services:
            if name.startswith(REFLECTION_PREFIX):
                continue
            try:
                service = source.pool.FindServiceByName(name)
            except KeyError as exc:
                raise GrpcError(f"Could not resolve service {name}: {exc}") from exc
            services.append(
                GrpcServiceInfo(name=service.full_name, methods=[_method_info(m) for m in service.methods])
            )
        services.sort(key=lambda s: s.name)
        return DescribeResult(ok=True, services=services)
    finally:
        source.close()


# --------------------------------------------------------------------------- #
# Invoke
# --------------------------------------------------------------------------- #


def _message_to_dict(message) -> Any:
    try:
        text = json_format.MessageToJson(
            message, always_print_fields_with_no_presence=True, indent=None
        )
    except TypeError:  # older protobuf
        text = json_format.MessageToJson(message, including_default_value_fields=True, indent=None)
    return json.loads(text)


def _find_method(pool, service_name: str, method_name: str) -> MethodDescriptor:
    service_name = (service_name or "").strip().lstrip("/")
    method_name = (method_name or "").strip()
    if not service_name and "/" in method_name:
        service_name, method_name = method_name.lstrip("/").split("/", 1)
    if not service_name or not method_name:
        raise GrpcError("Pick a service and method")
    try:
        service = pool.FindServiceByName(service_name)
    except KeyError as exc:
        raise GrpcError(f"Service not found: {service_name}") from exc
    method = service.methods_by_name.get(method_name)
    if method is None:
        raise GrpcError(f"Method not found: {service_name}/{method_name}")
    return method


def _parse_requests(text: str, request_cls, streaming: bool) -> list:
    raw = (text or "").strip() or "{}"
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise GrpcError(f"Message is not valid JSON: {exc}") from exc
    items = data if streaming and isinstance(data, list) else [data]
    if not streaming and isinstance(data, list):
        raise GrpcError("This method takes a single message (a JSON object), not an array")
    messages = []
    for index, item in enumerate(items):
        msg = request_cls()
        try:
            json_format.ParseDict(item, msg)
        except json_format.ParseError as exc:
            where = f" (message {index + 1})" if len(items) > 1 else ""
            raise GrpcError(f"Message does not match {request_cls.DESCRIPTOR.full_name}{where}: {exc}") from exc
        messages.append(msg)
    return messages


def _pairs(metadata) -> list[list[str]]:
    pairs = []
    for item in metadata or []:
        key, value = item[0], item[1]
        if isinstance(value, bytes):
            import base64

            value = base64.b64encode(value).decode("ascii")
        pairs.append([str(key), str(value)])
    return pairs


def _invoke_sync(payload: InvokePayload) -> InvokeResult:
    source = _open_source(payload, need_channel=True)
    started = time.perf_counter()
    try:
        method = _find_method(source.pool, payload.service, payload.method)
        request_cls = message_factory.GetMessageClass(method.input_type)
        response_cls = message_factory.GetMessageClass(method.output_type)
        requests = _parse_requests(payload.message, request_cls, method.client_streaming)
        path = f"/{method.containing_service.full_name}/{method.name}"
        serializer = lambda msg: msg.SerializeToString()  # noqa: E731
        deserializer = response_cls.FromString
        metadata = _metadata(payload.metadata)
        timeout = payload.timeout if payload.timeout and payload.timeout > 0 else None
        channel = source.channel
        started = time.perf_counter()

        responses: list = []
        call = None
        try:
            if not method.client_streaming and not method.server_streaming:
                stub = channel.unary_unary(path, request_serializer=serializer, response_deserializer=deserializer)
                response, call = stub.with_call(requests[0], timeout=timeout, metadata=metadata)
                responses.append(response)
            elif not method.client_streaming and method.server_streaming:
                stub = channel.unary_stream(path, request_serializer=serializer, response_deserializer=deserializer)
                call = stub(requests[0], timeout=timeout, metadata=metadata)
                responses.extend(call)
            elif method.client_streaming and not method.server_streaming:
                stub = channel.stream_unary(path, request_serializer=serializer, response_deserializer=deserializer)
                response, call = stub.with_call(iter(requests), timeout=timeout, metadata=metadata)
                responses.append(response)
            else:
                stub = channel.stream_stream(path, request_serializer=serializer, response_deserializer=deserializer)
                call = stub(iter(requests), timeout=timeout, metadata=metadata)
                responses.extend(call)
        except grpc.RpcError as exc:
            elapsed = (time.perf_counter() - started) * 1000
            code = exc.code() if hasattr(exc, "code") else None
            if code is None or (code == grpc.StatusCode.UNAVAILABLE and not responses and _is_transport(exc)):
                return InvokeResult(
                    ok=False,
                    status_code=code.value[0] if code is not None else None,
                    status_name=code.name if code is not None else None,
                    status_details=exc.details() if hasattr(exc, "details") else "",
                    time_ms=round(elapsed, 2),
                    error=f"Could not reach {payload.target}: {_rpc_error_text(exc)}",
                )
            body = _render(responses, method.server_streaming) if responses else ""
            return InvokeResult(
                ok=True,
                status_code=code.value[0],
                status_name=code.name,
                status_details=exc.details() or "",
                response=body,
                messages=len(responses),
                headers=_pairs(_safe(exc, "initial_metadata")),
                trailers=_pairs(_safe(exc, "trailing_metadata")),
                time_ms=round(elapsed, 2),
                size=len(body.encode("utf-8")),
            )

        elapsed = (time.perf_counter() - started) * 1000
        body = _render(responses, method.server_streaming)
        code = call.code() if call is not None else grpc.StatusCode.OK
        return InvokeResult(
            ok=True,
            status_code=code.value[0],
            status_name=code.name,
            status_details=(call.details() if call is not None else "") or "",
            response=body,
            messages=len(responses),
            headers=_pairs(_safe(call, "initial_metadata")),
            trailers=_pairs(_safe(call, "trailing_metadata")),
            time_ms=round(elapsed, 2),
            size=len(body.encode("utf-8")),
        )
    finally:
        source.close()


def _is_transport(exc: grpc.RpcError) -> bool:
    details = (exc.details() if hasattr(exc, "details") else "") or ""
    markers = ("failed to connect", "connection refused", "dns resolution", "name resolution", "connect failed",
               "handshake", "ssl", "unreachable", "socket closed", "no address")
    return any(marker in details.lower() for marker in markers)


def _safe(obj, attr: str):
    try:
        fn = getattr(obj, attr, None)
        return fn() if callable(fn) else None
    except Exception:
        return None


def _render(responses: list, streaming: bool) -> str:
    items = [_message_to_dict(r) for r in responses]
    if streaming:
        return json.dumps(items, indent=2, ensure_ascii=False)
    return json.dumps(items[0] if items else {}, indent=2, ensure_ascii=False)


# --------------------------------------------------------------------------- #
# Public async API (never raises)
# --------------------------------------------------------------------------- #


async def describe(payload: DescribePayload) -> DescribeResult:
    try:
        return await asyncio.to_thread(_describe_sync, payload)
    except GrpcError as exc:
        return DescribeResult(ok=False, error=str(exc))
    except grpc.RpcError as exc:
        return DescribeResult(ok=False, error=_rpc_error_text(exc))
    except Exception as exc:  # pragma: no cover - defensive
        return DescribeResult(ok=False, error=f"{type(exc).__name__}: {exc}")


async def invoke(payload: InvokePayload) -> InvokeResult:
    started = time.perf_counter()
    try:
        return await asyncio.to_thread(_invoke_sync, payload)
    except GrpcError as exc:
        error = str(exc)
    except grpc.RpcError as exc:
        error = _rpc_error_text(exc)
    except Exception as exc:  # pragma: no cover - defensive
        error = f"{type(exc).__name__}: {exc}"
    return InvokeResult(ok=False, error=error, time_ms=round((time.perf_counter() - started) * 1000, 2))
