// gRPC requests: a request node with protocol "grpc" keeps its settings in
// req.grpc. The server side (yosman/grpc_client.py) describes services via
// reflection or uploaded .proto files and invokes methods dynamically.

const EMPTY_GRPC_MESSAGE = "{\n  \n}";

function defaultGrpc() {
  return {
    service: "",
    method: "",
    message: EMPTY_GRPC_MESSAGE,
    metadata: [kv()],
    tls: false,
    use_reflection: true,
    proto_files: [],
    timeout: 30,
    methods: [],
  };
}

// Fills in missing settings in place — callers hold on to the returned
// object, so it must stay the one attached to the request.
function ensureGrpc(req) {
  if (!req.grpc || typeof req.grpc !== "object") req.grpc = defaultGrpc();
  const g = req.grpc;
  for (const [key, value] of Object.entries(defaultGrpc())) {
    if (g[key] === undefined) g[key] = value;
  }
  if (!Array.isArray(g.metadata) || !g.metadata.length) g.metadata = [kv()];
  if (!Array.isArray(g.proto_files)) g.proto_files = [];
  if (!Array.isArray(g.methods)) g.methods = [];
  return g;
}

function emptyGrpcRequest(name = "New gRPC request") {
  const req = emptyRequest(name);
  req.protocol = "grpc";
  req.method = "GRPC";
  req.url = "localhost:50051";
  req.headers = [kv()];
  req.grpc = defaultGrpc();
  return req;
}

async function apiGrpc(path, payload) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`gRPC call failed (HTTP ${res.status})`);
  return res.json();
}

function grpcBasePayload(req, vars) {
  const g = ensureGrpc(req);
  const metadata = {};
  for (const row of g.metadata || []) {
    if (row.enabled !== false && row.key) metadata[interpolate(row.key, vars).toLowerCase()] = interpolate(row.value || "", vars);
  }
  const useReflection = g.use_reflection !== false;
  return {
    target: interpolate(req.url || "", vars).trim(),
    tls: Boolean(g.tls),
    verify: true,
    metadata,
    use_reflection: useReflection,
    proto_files: useReflection ? [] : g.proto_files.map((f) => ({ name: f.name, content: f.content || "" })),
    timeout: Math.max(1, Math.min(600, Number(g.timeout) || 30)),
  };
}

function grpcMethodEntry(g) {
  return (g.methods || []).find((m) => m.service === g.service && m.method === g.method) || null;
}

function grpcCallType(entry) {
  if (!entry) return "";
  if (entry.client_streaming && entry.server_streaming) return "bidirectional streaming";
  if (entry.client_streaming) return "client streaming";
  if (entry.server_streaming) return "server streaming";
  return "unary";
}

function isBlankGrpcMessage(text) {
  const t = String(text || "").replace(/\s+/g, "");
  return !t || t === "{}" || t === "[]";
}

async function loadGrpcMethods(req, { quiet = false } = {}) {
  const g = ensureGrpc(req);
  const vars = resolveVarsFor(req);
  const payload = { ...grpcBasePayload(req, vars), timeout: 10 };
  if (payload.use_reflection && !payload.target) {
    toast("Enter the server address first, e.g. localhost:50051");
    return false;
  }
  if (!payload.use_reflection && !payload.proto_files.length) {
    toast("Add a .proto file under Service definition first");
    return false;
  }
  const btn = document.getElementById("btn-grpc-load");
  btn.disabled = true;
  btn.textContent = "Loading…";
  try {
    const res = await apiGrpc("/api/grpc/describe", payload);
    if (!res.ok) {
      toast(res.error || "Could not load services");
      return false;
    }
    g.methods = [];
    for (const service of res.services || []) {
      for (const m of service.methods || []) {
        g.methods.push({
          service: service.name,
          method: m.name,
          client_streaming: Boolean(m.client_streaming),
          server_streaming: Boolean(m.server_streaming),
          input_type: m.input_type,
          output_type: m.output_type,
          input_template: m.input_template || "{}",
        });
      }
    }
    if (!grpcMethodEntry(g) && g.methods.length) {
      g.service = g.methods[0].service;
      g.method = g.methods[0].method;
    }
    const entry = grpcMethodEntry(g);
    if (entry && isBlankGrpcMessage(g.message)) g.message = grpcExampleMessage(entry);
    persist();
    if (currentRequest()?.id === req.id) loadEditor();
    if (!quiet) toast(g.methods.length ? `Loaded ${g.methods.length} method${g.methods.length === 1 ? "" : "s"}` : "The server reported no services");
    return true;
  } catch (err) {
    toast(err.message);
    return false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Load methods";
  }
}

function grpcExampleMessage(entry) {
  const template = entry.input_template || "{}";
  if (entry.client_streaming) {
    try {
      return JSON.stringify([JSON.parse(template)], null, 2);
    } catch {
      return `[\n${template}\n]`;
    }
  }
  return template;
}

function renderGrpcMethodSelect(req) {
  const g = ensureGrpc(req);
  const sel = document.getElementById("grpc-method");
  const current = g.service && g.method ? `${g.service}/${g.method}` : "";
  if (!g.methods.length) {
    sel.innerHTML = current
      ? `<option value="${escapeHtml(current)}">${escapeHtml(current)}</option>`
      : `<option value="">Select a method — click Load methods</option>`;
    sel.value = current;
    return;
  }
  const groups = new Map();
  for (const m of g.methods) {
    if (!groups.has(m.service)) groups.set(m.service, []);
    groups.get(m.service).push(m);
  }
  let html = current && !grpcMethodEntry(g) ? `<option value="${escapeHtml(current)}">${escapeHtml(current)} (not on server)</option>` : "";
  for (const [service, methods] of groups) {
    const short = service.split(".").pop();
    html += `<optgroup label="${escapeHtml(service)}">${methods
      .map((m) => {
        const value = `${m.service}/${m.method}`;
        const tag = grpcCallType(m) === "unary" ? "" : ` · ${grpcCallType(m)}`;
        return `<option value="${escapeHtml(value)}">${escapeHtml(short)} / ${escapeHtml(m.method)}${tag}</option>`;
      })
      .join("")}</optgroup>`;
  }
  sel.innerHTML = html;
  sel.value = current;
}

function renderGrpcProtoList(req) {
  const g = ensureGrpc(req);
  const list = document.getElementById("grpc-proto-list");
  list.innerHTML = g.proto_files.length
    ? g.proto_files
        .map(
          (file, i) => `<details class="proto-file" ${file._open ? "open" : ""} data-proto-i="${i}">
            <summary>
              <input type="text" class="proto-name" data-proto-name="${i}" value="${escapeHtml(file.name)}" spellcheck="false" />
              <span class="muted">${(file.content || "").split("\n").length} lines</span>
              <button type="button" class="del-row" data-proto-del="${i}" title="Remove">×</button>
            </summary>
            <textarea class="code-area" data-proto-content="${i}" spellcheck="false">${escapeHtml(file.content || "")}</textarea>
          </details>`
        )
        .join("")
    : `<p class="muted">No proto files yet.</p>`;
  for (const file of g.proto_files) delete file._open;
}

function loadGrpcEditor(req) {
  const g = ensureGrpc(req);
  renderGrpcMethodSelect(req);
  document.getElementById("grpc-message").value = g.message || "";
  document.getElementById("grpc-tls").checked = Boolean(g.tls);
  document.getElementById("grpc-timeout").value = g.timeout || 30;
  document.getElementById("grpc-src-reflection").checked = g.use_reflection !== false;
  document.getElementById("grpc-src-proto").checked = g.use_reflection === false;
  document.getElementById("grpc-proto-box").classList.toggle("hidden", g.use_reflection !== false);
  document.getElementById("grpc-reflection-hint").classList.toggle("hidden", g.use_reflection === false);
  renderKv("grpc-meta-body", g.metadata, "grpcmeta");
  renderGrpcProtoList(req);
  updateGrpcMethodInfo(req);
}

function updateGrpcMethodInfo(req) {
  const g = ensureGrpc(req);
  const entry = grpcMethodEntry(g);
  document.getElementById("grpc-method-info").textContent = entry
    ? `${grpcCallType(entry)} · ${entry.input_type} → ${entry.output_type}`
    : g.methods.length
      ? ""
      : "Load methods to get an example message.";
}

function readGrpcEditor(req) {
  const g = ensureGrpc(req);
  g.message = document.getElementById("grpc-message").value;
  g.tls = document.getElementById("grpc-tls").checked;
  g.timeout = Number(document.getElementById("grpc-timeout").value) || 30;
  g.use_reflection = !document.getElementById("grpc-src-proto").checked;
}

async function executeGrpcRequest(req, options = {}) {
  const g = ensureGrpc(req);
  const envId = options.envId;
  const collection = collectionOf(req.id);
  let snap = scopeSnapshot(collection, envId);
  let vars = mergedVars(snap, options);
  let base = grpcBasePayload(req, vars);
  const pre = await runUserScript(req.pre_request_script, {
    ...scriptContext(req, snap, options, "prerequest"),
    request: { method: "GRPC", url: base.target, headers: base.metadata, body: interpolate(g.message || "", vars) },
    response: null,
  });
  applyScriptResult(collection, envId, snap, pre);
  const label = g.service && g.method ? `${g.service}/${g.method}` : "";
  if (pre.skipRequest) {
    persist();
    return { skipped: true, status: null, reason: "Skipped", tests: pre.tests, logs: pre.logs, time_ms: 0, size: 0, url: `${base.target} ${label}`, nextRequest: pre.nextRequest };
  }
  if (!g.service || !g.method) {
    return { error: "Pick a method first — click Load methods.", status: null, tests: pre.tests, logs: pre.logs, time_ms: 0, url: base.target };
  }

  snap = scopeSnapshot(collection, envId);
  vars = mergedVars(snap, options);
  base = grpcBasePayload(req, vars);
  applyHeaderEdits(base.metadata, pre.headerEdits);
  const payload = { ...base, service: g.service, method: g.method, message: interpolate(g.message || "", vars) };
  const res = await apiGrpc("/api/grpc/invoke", payload);
  const result = {
    ok: Boolean(res.ok),
    status: res.status_code ?? null,
    reason: res.status_name || "",
    headers: [...(res.headers || []), ...(res.trailers || [])],
    body: res.response || "",
    content_type: "application/json",
    time_ms: res.time_ms || 0,
    size: res.size || 0,
    error: res.error || null,
    grpc: {
      headers: res.headers || [],
      trailers: res.trailers || [],
      messages: res.messages ?? null,
      details: res.status_details || "",
    },
  };
  const post = await runUserScript(req.test_script, {
    ...scriptContext(req, snap, options, "test"),
    request: { method: "GRPC", url: payload.target, headers: payload.metadata, body: payload.message },
    response: result,
  });
  applyScriptResult(collection, envId, snap, post);
  persist();
  const url = `${payload.target} ${label}`;
  recordHistory(req, url, result);
  return {
    ...result,
    tests: [...pre.tests, ...post.tests],
    logs: [...pre.logs, ...post.logs],
    url,
    request: { method: "GRPC", url, target: payload.target, headers: payload.metadata, body: payload.message },
    nextRequest: post.nextRequest !== undefined ? post.nextRequest : pre.nextRequest,
  };
}

function bindGrpc() {
  document.getElementById("btn-grpc-load").addEventListener("click", () => {
    const req = currentRequest();
    if (req && req.protocol === "grpc") {
      readEditor();
      loadGrpcMethods(req);
    }
  });
  document.getElementById("grpc-method").addEventListener("change", (e) => {
    const req = currentRequest();
    if (!req) return;
    const g = ensureGrpc(req);
    const [service, ...rest] = e.target.value.split("/");
    g.service = service || "";
    g.method = rest.join("/");
    const entry = grpcMethodEntry(g);
    if (entry && isBlankGrpcMessage(g.message)) {
      g.message = grpcExampleMessage(entry);
      document.getElementById("grpc-message").value = g.message;
    }
    updateGrpcMethodInfo(req);
    persist();
  });
  document.getElementById("btn-grpc-example").addEventListener("click", () => {
    const req = currentRequest();
    if (!req) return;
    const g = ensureGrpc(req);
    const entry = grpcMethodEntry(g);
    if (!entry) {
      toast("Load methods and pick one first");
      return;
    }
    g.message = grpcExampleMessage(entry);
    document.getElementById("grpc-message").value = g.message;
    persist();
  });
  document.getElementById("btn-grpc-format").addEventListener("click", () => {
    const el = document.getElementById("grpc-message");
    try {
      el.value = JSON.stringify(JSON.parse(el.value), null, 2);
      readEditor();
    } catch {
      toast("Message is not valid JSON");
    }
  });
  for (const id of ["grpc-src-reflection", "grpc-src-proto"]) {
    document.getElementById(id).addEventListener("change", () => {
      const req = currentRequest();
      if (!req) return;
      readEditor();
      loadGrpcEditor(req);
    });
  }
  document.getElementById("btn-grpc-add-proto").addEventListener("click", () => document.getElementById("grpc-proto-input").click());
  document.getElementById("btn-grpc-new-proto").addEventListener("click", () => {
    const req = currentRequest();
    if (!req) return;
    const g = ensureGrpc(req);
    g.proto_files.push({ name: `service${g.proto_files.length ? g.proto_files.length + 1 : ""}.proto`, content: 'syntax = "proto3";\n\npackage example;\n', _open: true });
    persist();
    renderGrpcProtoList(req);
  });
  document.getElementById("grpc-proto-input").addEventListener("change", async (e) => {
    const req = currentRequest();
    const files = [...e.target.files];
    e.target.value = "";
    if (!req || !files.length) return;
    const g = ensureGrpc(req);
    for (const file of files) {
      const content = await file.text();
      const existing = g.proto_files.find((f) => f.name === file.name);
      if (existing) existing.content = content;
      else g.proto_files.push({ name: file.name, content });
    }
    g.use_reflection = false;
    persist();
    loadGrpcEditor(req);
    toast(`Added ${files.length} proto file${files.length === 1 ? "" : "s"}`);
  });
  const list = document.getElementById("grpc-proto-list");
  list.addEventListener("input", (e) => {
    const req = currentRequest();
    if (!req) return;
    const g = ensureGrpc(req);
    if (e.target.dataset.protoName !== undefined) g.proto_files[Number(e.target.dataset.protoName)].name = e.target.value;
    if (e.target.dataset.protoContent !== undefined) g.proto_files[Number(e.target.dataset.protoContent)].content = e.target.value;
    persist();
  });
  list.addEventListener("click", (e) => {
    const del = e.target.closest("[data-proto-del]");
    if (del) {
      e.preventDefault();
      const req = currentRequest();
      if (!req) return;
      ensureGrpc(req).proto_files.splice(Number(del.dataset.protoDel), 1);
      persist();
      renderGrpcProtoList(req);
      return;
    }
    // Typing a file name inside <summary> shouldn't toggle the <details>.
    if (e.target.closest(".proto-name")) e.preventDefault();
  });
  list.addEventListener("keydown", (e) => {
    if (e.target.closest(".proto-name") && (e.key === " " || e.key === "Enter")) e.stopPropagation();
  });
  list.addEventListener("keyup", (e) => {
    if (e.target.closest(".proto-name") && e.key === " ") e.preventDefault();
  });
}
