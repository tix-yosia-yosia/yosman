const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const state = {
  workspace: null,
  openIds: [],
  activeId: null,
  view: "builder",
  responses: {},
  bodyMode: "pretty",
  sending: false,
  selectedEnvId: null,
  collapsed: new Set(),
  search: "",
};

let persistTimer = null;
let skipEditorSync = false;

function uid(prefix = "id") {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 2400);
}

function kv(key = "", value = "", enabled = true) {
  return { key, value, enabled };
}

function emptyAuth() {
  return { token: "", username: "", password: "", api_key: "", api_value: "", api_in: "header" };
}

function emptyRequest(name = "New request") {
  return {
    id: uid("req"),
    type: "request",
    name,
    method: "GET",
    url: "{{baseUrl}}/",
    params: [kv()],
    headers: [kv("Accept", "application/json")],
    body_type: "none",
    body: "",
    auth_type: "none",
    auth: emptyAuth(),
    pre_request_script: "",
    test_script: "",
    description: "",
    mock_enabled: false,
    mock_status: 200,
    mock_delay_ms: 0,
    mock_body: "",
    mock_headers: [kv("Content-Type", "application/json")],
  };
}

function walk(nodes, visit) {
  for (const node of nodes || []) {
    visit(node);
    if (node.type === "folder") walk(node.children, visit);
  }
}

function findNode(nodes, id) {
  for (const node of nodes || []) {
    if (node.id === id) return node;
    if (node.type === "folder") {
      const found = findNode(node.children, id);
      if (found) return found;
    }
  }
  return null;
}

function locate(id) {
  for (const collection of state.workspace.collections) {
    if (collection.id === id) return { collection, node: collection, parent: null };
    const found = findNode(collection.children, id);
    if (found) return { collection, node: found, parent: collection };
  }
  return null;
}

function removeNode(nodes, id) {
  const index = (nodes || []).findIndex((n) => n.id === id);
  if (index >= 0) {
    nodes.splice(index, 1);
    return true;
  }
  for (const node of nodes || []) {
    if (node.type === "folder" && removeNode(node.children || [], id)) return true;
  }
  return false;
}

function findParentInfo(nodes, id, parentNode) {
  for (let index = 0; index < (nodes || []).length; index += 1) {
    const node = nodes[index];
    if (node.id === id) return { array: nodes, index, parentNode };
    if (node.type === "folder") {
      const found = findParentInfo(node.children, id, node);
      if (found) return found;
    }
  }
  return null;
}

// Unlike locate(), which only reports the top-level collection, this reports
// the node's immediate container (a folder or the collection root) — needed
// to reorder/move it in place.
function locateParentInfo(id) {
  for (const collection of state.workspace.collections) {
    if (collection.id === id) return null;
    const found = findParentInfo(collection.children, id, collection);
    if (found) return found;
  }
  return null;
}

function isAncestor(folderNode, targetId) {
  if (folderNode.type !== "folder") return false;
  let found = false;
  walk(folderNode.children, (child) => {
    if (child.id === targetId) found = true;
  });
  return found;
}

function currentRequest() {
  if (!state.activeId || !state.workspace) return null;
  const loc = locate(state.activeId);
  return loc && loc.node.type === "request" ? loc.node : null;
}

function envById(id) {
  if (!id) return null;
  return (state.workspace.environments || []).find((e) => e.id === id) || null;
}

function activeEnv() {
  return envById(state.workspace.active_environment_id);
}

function rowsToMap(rows) {
  const map = {};
  for (const row of rows || []) {
    if (row.enabled !== false && row.key) map[row.key] = row.value ?? "";
  }
  return map;
}

// envId undefined → the active environment; null → no environment.
function envMap(envId) {
  const env = envId === undefined ? activeEnv() : envById(envId);
  return rowsToMap(env?.variables);
}

function globalsMap() {
  return rowsToMap(state.workspace.globals);
}

// All variables visible to a request, lowest precedence first:
// globals < collection < environment.
function resolveVarsFor(req, envId) {
  const collection = req ? collectionOf(req.id) : null;
  return { ...globalsMap(), ...collectionVarMap(collection), ...envMap(envId) };
}

function interpolate(text, vars) {
  if (text == null) return "";
  if (vars && vars[RAW_VARS]) return String(text);
  const builtins = {
    origin: location.origin,
    $timestamp: String(Date.now()),
    $isoTimestamp: new Date().toISOString(),
    $guid: crypto.randomUUID(),
    $randomInt: String(Math.floor(Math.random() * 1000)),
  };
  return String(text).replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(builtins, key)) return builtins[key];
    if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key];
    return match;
  });
}

function persist(immediate = false) {
  const save = () => apiSaveWorkspace(state.workspace).catch((err) => toast(err.message));
  if (immediate) return save();
  clearTimeout(persistTimer);
  persistTimer = setTimeout(save, 400);
  const btn = document.getElementById("btn-save");
  if (btn) {
    btn.textContent = "Saved";
  }
}

function collectionOf(requestId) {
  return locate(requestId)?.collection || null;
}

function collectionVarMap(collection) {
  return rowsToMap(collection?.variables);
}

function insertVarRow(rows, row) {
  // Keep the blank "type here" row at the end of the table.
  const last = rows[rows.length - 1];
  if (last && !last.key && !last.value) rows.splice(rows.length - 1, 0, row);
  else rows.push(row);
}

// Write what a script changed in one variable scope back to its rows:
// before = the map the script started with, after = the map it ended with.
function applyScopeChanges(rows, before, after) {
  let changed = false;
  for (const [key, value] of Object.entries(after || {})) {
    if (before[key] === value) continue;
    const row = rows.find((item) => item.key === key);
    if (row) {
      row.value = value;
      row.enabled = true;
    } else {
      insertVarRow(rows, kv(key, value));
    }
    changed = true;
  }
  for (const key of Object.keys(before || {})) {
    if (after && Object.prototype.hasOwnProperty.call(after, key)) continue;
    for (let i = rows.length - 1; i >= 0; i -= 1) if (rows[i].key === key) rows.splice(i, 1);
    changed = true;
  }
  return changed;
}

function setVariable(scope, key, value, req) {
  let rows;
  if (scope === "env") rows = activeEnv()?.variables;
  else if (scope === "col") {
    const collection = req ? collectionOf(req.id) : null;
    if (collection) rows = collection.variables = collection.variables || [];
  } else rows = state.workspace.globals = state.workspace.globals || [];
  if (!rows) return false;
  const row = rows.find((item) => item.key === key);
  if (row) {
    row.value = value;
    row.enabled = true;
  } else insertVarRow(rows, kv(key, value));
  persist();
  return true;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function jsonPrimitiveHtml(value) {
  if (typeof value === "string") return `<span class="j-str">${escapeHtml(JSON.stringify(value))}</span>`;
  if (typeof value === "number") return `<span class="j-num">${escapeHtml(String(value))}</span>`;
  if (typeof value === "boolean") return `<span class="j-bool">${value}</span>`;
  return `<span class="j-null">null</span>`;
}

function jsonKeyHtml(key) {
  return `<span class="j-key">${escapeHtml(JSON.stringify(String(key)))}</span><span class="j-punc">: </span>`;
}

// Renders one value as a line (leaf) or a collapsible node (object/array),
// recursing into children. Each node keeps its own open/close bracket lines
// so collapsing it can hide everything between them and show an inline
// summary instead.
function jsonNodeHtml(value, keyHtml, trailingComma) {
  const comma = trailingComma ? `<span class="j-punc">,</span>` : "";
  if (value !== null && typeof value === "object") {
    const isArray = Array.isArray(value);
    const entries = isArray ? value.map((v, i) => [i, v]) : Object.entries(value);
    const open = isArray ? "[" : "{";
    const close = isArray ? "]" : "}";
    if (!entries.length) {
      return `<div class="j-line"><span class="j-gutter"></span><span class="j-content">${keyHtml}<span class="j-punc">${open}${close}</span>${comma}</span></div>`;
    }
    const count = entries.length;
    const noun = isArray ? "item" : "key";
    const childrenHtml = entries
      .map(([k, v], idx) => jsonNodeHtml(v, isArray ? "" : jsonKeyHtml(k), idx < count - 1))
      .join("");
    return `<div class="j-node">
      <div class="j-line j-toggle-line" data-j-toggle>
        <span class="j-gutter"><span class="j-caret">▾</span></span>
        <span class="j-content">${keyHtml}<span class="j-punc">${open}</span><span class="j-collapsed-summary"> ${count} ${noun}${count === 1 ? "" : "s"} ${close}${comma}</span></span>
      </div>
      <div class="j-children">${childrenHtml}</div>
      <div class="j-line j-close"><span class="j-gutter"></span><span class="j-content"><span class="j-punc">${close}</span>${comma}</span></div>
    </div>`;
  }
  return `<div class="j-line"><span class="j-gutter"></span><span class="j-content">${keyHtml}${jsonPrimitiveHtml(value)}${comma}</span></div>`;
}

function jsonTreeHtml(text) {
  const value = JSON.parse(text);
  return `<div class="j-tree">${jsonNodeHtml(value, "", false)}</div>`;
}

function matchesSearch(node) {
  const q = state.search.trim().toLowerCase();
  if (!q) return true;
  let hit = `${node.name || ""} ${node.url || ""} ${node.method || ""}`.toLowerCase().includes(q);
  if (node.type === "folder") {
    walk(node.children, (child) => {
      if (`${child.name || ""} ${child.url || ""}`.toLowerCase().includes(q)) hit = true;
    });
  }
  return hit;
}

function renderTree() {
  const root = document.getElementById("tree");
  const html = (state.workspace.collections || [])
    .filter((col) => {
      if (!state.search.trim()) return true;
      return col.name.toLowerCase().includes(state.search.toLowerCase()) || treeHasMatch(col.children);
    })
    .map(renderCollection)
    .join("");
  root.innerHTML = html || `<p class="muted pad">No collections yet.</p>`;
}

function treeHasMatch(nodes) {
  for (const node of nodes || []) {
    if (matchesSearch(node)) return true;
  }
  return false;
}

function renderCollection(col) {
  const open = !state.collapsed.has(col.id);
  return `<div class="tree-col" data-id="${col.id}">
    <div class="tree-col-h" data-act="toggle" data-id="${col.id}" data-drop="collection" data-drop-id="${col.id}">
      <span class="caret">${open ? "▼" : "▶"}</span>
      <span class="tree-name">${escapeHtml(col.name)}</span>
      <button class="icon-btn" data-act="menu" data-kind="collection" data-id="${col.id}" title="More">⋯</button>
    </div>
    ${open ? `<div class="tree-children">${renderNodes(col.children)}</div>` : ""}
  </div>`;
}

function renderNodes(nodes) {
  return (nodes || [])
    .filter(matchesSearch)
    .map((node) => {
      if (node.type === "folder") {
        const open = !state.collapsed.has(node.id);
        return `<div data-id="${node.id}">
          <div class="tree-folder-h" data-act="toggle" data-id="${node.id}" draggable="true" data-drag-id="${node.id}" data-drop="folder" data-drop-id="${node.id}">
            <span class="caret">${open ? "▼" : "▶"}</span>
            <span class="tree-name">${escapeHtml(node.name)}</span>
            <button class="icon-btn" data-act="menu" data-kind="folder" data-id="${node.id}">⋯</button>
          </div>
          ${open ? `<div class="tree-children">${renderNodes(node.children)}</div>` : ""}
        </div>`;
      }
      const active = node.id === state.activeId ? " active" : "";
      return `<div class="tree-item${active}" data-act="open" data-id="${node.id}" draggable="true" data-drag-id="${node.id}" data-drop="request" data-drop-id="${node.id}">
        <span class="method ${escapeHtml(node.method)}">${escapeHtml(node.method)}</span>
        <span class="tree-name">${escapeHtml(node.name)}</span>
        <button class="icon-btn" data-act="menu" data-kind="request" data-id="${node.id}">⋯</button>
      </div>`;
    })
    .join("");
}

let dragNodeId = null;

function clearDropIndicators() {
  document.querySelectorAll(".drop-before, .drop-after, .drop-into").forEach((el) => {
    el.classList.remove("drop-before", "drop-after", "drop-into");
  });
}

function dropPlacement(e, target) {
  const dropKind = target.dataset.drop;
  const dropId = target.dataset.dropId;
  if (dropKind === "collection") return { dropKind, dropId, placement: "into" };
  const rect = target.getBoundingClientRect();
  const offset = e.clientY - rect.top;
  if (dropKind === "folder") {
    if (offset < rect.height * 0.25) return { dropKind, dropId, placement: "before" };
    if (offset > rect.height * 0.75) return { dropKind, dropId, placement: "after" };
    return { dropKind, dropId, placement: "into" };
  }
  return { dropKind, dropId, placement: offset < rect.height / 2 ? "before" : "after" };
}

function moveNodeByDrop(dragId, dropId, placement) {
  const dragInfo = locateParentInfo(dragId);
  if (!dragInfo || dropId === dragId) return;
  const draggedNode = dragInfo.array[dragInfo.index];

  if (draggedNode.type === "folder" && isAncestor(draggedNode, dropId)) {
    toast("Can't move a folder into itself");
    return;
  }

  let destArray;
  let destIndex;
  if (placement === "into") {
    const container = locate(dropId)?.node;
    if (!container) return;
    container.children = container.children || [];
    destArray = container.children;
    destIndex = destArray.length;
  } else {
    const targetInfo = locateParentInfo(dropId);
    if (!targetInfo) return;
    destArray = targetInfo.array;
    destIndex = placement === "before" ? targetInfo.index : targetInfo.index + 1;
  }

  dragInfo.array.splice(dragInfo.index, 1);
  if (destArray === dragInfo.array && dragInfo.index < destIndex) destIndex -= 1;
  destArray.splice(Math.max(0, Math.min(destIndex, destArray.length)), 0, draggedNode);

  persist();
  renderTree();
  renderTabs();
}

function bindTreeDragDrop() {
  const tree = document.getElementById("tree");

  tree.addEventListener("dragstart", (e) => {
    const handle = e.target.closest("[data-drag-id]");
    if (!handle) return;
    dragNodeId = handle.dataset.dragId;
    handle.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragNodeId);
  });

  tree.addEventListener("dragover", (e) => {
    if (!dragNodeId) return;
    const target = e.target.closest("[data-drop]");
    if (!target || target.dataset.dropId === dragNodeId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    clearDropIndicators();
    const { placement } = dropPlacement(e, target);
    target.classList.add(`drop-${placement}`);
  });

  tree.addEventListener("dragleave", (e) => {
    const target = e.target.closest("[data-drop]");
    if (target && !target.contains(e.relatedTarget)) {
      target.classList.remove("drop-before", "drop-after", "drop-into");
    }
  });

  tree.addEventListener("drop", (e) => {
    if (!dragNodeId) return;
    const target = e.target.closest("[data-drop]");
    clearDropIndicators();
    const draggedId = dragNodeId;
    dragNodeId = null;
    if (!target || target.dataset.dropId === draggedId) return;
    e.preventDefault();
    const { dropId, placement } = dropPlacement(e, target);
    moveNodeByDrop(draggedId, dropId, placement);
  });

  tree.addEventListener("dragend", () => {
    clearDropIndicators();
    document.querySelectorAll(".dragging").forEach((el) => el.classList.remove("dragging"));
    dragNodeId = null;
  });
}

function renderTabs() {
  const el = document.getElementById("tabs");
  el.innerHTML = state.openIds
    .map((id) => {
      const loc = locate(id);
      if (!loc) return "";
      const req = loc.node;
      const active = id === state.activeId ? " active" : "";
      return `<div class="tab${active}" data-act="tab" data-id="${id}">
        <span class="method ${req.method}">${req.method}</span>
        <span>${escapeHtml(req.name)}</span>
        <button class="x" data-act="close-tab" data-id="${id}">×</button>
      </div>`;
    })
    .join("");
}

function renderEnvSelect() {
  const sel = document.getElementById("env-select");
  const current = state.workspace.active_environment_id;
  sel.innerHTML =
    `<option value="" ${current ? "" : "selected"}>No environment</option>` +
    (state.workspace.environments || [])
      .map(
        (env) =>
          `<option value="${env.id}" ${env.id === current ? "selected" : ""}>${escapeHtml(env.name)}</option>`
      )
      .join("");
}

function openRequest(id) {
  if (!state.openIds.includes(id)) state.openIds.push(id);
  state.activeId = id;
  renderTree();
  renderTabs();
  loadEditor();
  renderResponse();
  refreshVariablesDrawerIfOpen();
}

function closeTab(id) {
  state.openIds = state.openIds.filter((item) => item !== id);
  if (state.activeId === id) state.activeId = state.openIds[state.openIds.length - 1] || null;
  renderTabs();
  loadEditor();
  renderResponse();
  refreshVariablesDrawerIfOpen();
}

function kvRows(req, field) {
  if (field === "env") return currentEnv().variables;
  if (field === "grpcmeta") return ensureGrpc(req).metadata;
  return req[field];
}

function kvTbody(field) {
  if (field === "env") return "env-vars";
  if (field === "grpcmeta") return "grpc-meta-body";
  return `${field}-body`;
}

function renderKv(tbodyId, rows, kind) {
  const tbody = document.getElementById(tbodyId);
  const list = rows && rows.length ? rows : [kv()];
  tbody.innerHTML = list
    .map(
      (row, index) => `<tr>
        <td><input type="checkbox" data-kv="${kind}" data-i="${index}" data-f="enabled" ${row.enabled ? "checked" : ""} /></td>
        <td><input type="text" data-kv="${kind}" data-i="${index}" data-f="key" value="${escapeHtml(row.key || "")}" /></td>
        <td><input type="text" data-kv="${kind}" data-i="${index}" data-f="value" value="${escapeHtml(row.value || "")}" /></td>
        <td><button type="button" class="del-row" data-del-kv="${kind}" data-i="${index}">×</button></td>
      </tr>`
    )
    .join("");
}

function ensureKvTail(rows) {
  if (!rows.length || rows[rows.length - 1].key || rows[rows.length - 1].value) {
    rows.push(kv());
    return true;
  }
  return false;
}

function showAuthBoxes(type) {
  for (const id of ["auth-none", "auth-bearer", "auth-basic", "auth-apikey"]) {
    document.getElementById(id).classList.toggle("hidden", id !== `auth-${type}`);
  }
}

function loadEditor() {
  const req = currentRequest();
  const empty = document.getElementById("builder-empty");
  const body = document.getElementById("builder-body");
  if (!req) {
    empty.classList.remove("hidden");
    body.classList.add("hidden");
    return;
  }
  empty.classList.add("hidden");
  body.classList.remove("hidden");
  const isGrpc = req.protocol === "grpc";
  body.classList.toggle("proto-grpc", isGrpc);
  document.getElementById("req-url").placeholder = isGrpc ? "localhost:50051" : "https://api.example.com/{{resource}}";
  document.getElementById("btn-send").textContent = state.sending ? document.getElementById("btn-send").textContent : isGrpc ? "Invoke" : "Send";
  ensureVisibleSubtab();
  skipEditorSync = true;
  document.getElementById("req-name").value = req.name || "";
  document.getElementById("req-method").value = req.method || "GET";
  document.getElementById("req-url").value = req.url || "";
  document.getElementById("body-type").value = req.body_type || "none";
  document.getElementById("req-body").value = req.body || "";
  document.getElementById("auth-type").value = req.auth_type || "none";
  const auth = { ...emptyAuth(), ...(req.auth || {}) };
  req.auth = auth;
  document.getElementById("auth-token").value = auth.token || "";
  document.getElementById("auth-user").value = auth.username || "";
  document.getElementById("auth-pass").value = auth.password || "";
  document.getElementById("auth-key").value = auth.api_key || "";
  document.getElementById("auth-value").value = auth.api_value || "";
  document.getElementById("auth-in").value = auth.api_in || "header";
  document.getElementById("pre-script").value = req.pre_request_script || "";
  document.getElementById("test-script").value = req.test_script || "";
  document.getElementById("mock-enabled").checked = Boolean(req.mock_enabled);
  document.getElementById("mock-status").value = req.mock_status ?? 200;
  document.getElementById("mock-delay").value = req.mock_delay_ms ?? 0;
  document.getElementById("mock-body").value = req.mock_body || "";
  document.getElementById("req-desc").value = req.description || "";
  if (!req.params) req.params = [kv()];
  if (!req.headers) req.headers = [kv()];
  ensureKvTail(req.params);
  ensureKvTail(req.headers);
  renderKv("params-body", req.params, "params");
  renderKv("headers-body", req.headers, "headers");
  showAuthBoxes(req.auth_type || "none");
  if (isGrpc) loadGrpcEditor(req);
  updateScriptDots(req);
  skipEditorSync = false;
}

// Switching between an HTTP and a gRPC request hides some sub-tabs; make
// sure the active one is still visible.
function ensureVisibleSubtab() {
  const tabs = [...document.querySelectorAll("#req-subtabs .subtab")];
  const visible = (tab) => tab.offsetParent !== null || getComputedStyle(tab).display !== "none";
  const active = tabs.find((t) => t.classList.contains("active"));
  if (active && visible(active)) return;
  const first = tabs.find(visible);
  if (first) selectSubtab(first.dataset.panel);
}

function selectSubtab(panel) {
  document.querySelectorAll("#req-subtabs .subtab").forEach((t) => t.classList.toggle("active", t.dataset.panel === panel));
  document.querySelectorAll(".req-editor .panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${panel}`));
}

function updateScriptDots(req) {
  const pre = Boolean((req?.pre_request_script || "").trim());
  const post = Boolean((req?.test_script || "").trim());
  document.getElementById("pre-dot").classList.toggle("hidden", !pre);
  document.getElementById("post-dot").classList.toggle("hidden", !post);
  document.getElementById("scripts-dot").classList.toggle("hidden", !pre && !post);
}

function readEditor() {
  if (skipEditorSync) return;
  const req = currentRequest();
  if (!req) return;
  const prevName = req.name;
  const prevMethod = req.method;
  req.name = document.getElementById("req-name").value;
  if (req.protocol !== "grpc") req.method = document.getElementById("req-method").value;
  req.url = document.getElementById("req-url").value;
  req.body_type = document.getElementById("body-type").value;
  req.body = document.getElementById("req-body").value;
  req.auth_type = document.getElementById("auth-type").value;
  req.auth.token = document.getElementById("auth-token").value;
  req.auth.username = document.getElementById("auth-user").value;
  req.auth.password = document.getElementById("auth-pass").value;
  req.auth.api_key = document.getElementById("auth-key").value;
  req.auth.api_value = document.getElementById("auth-value").value;
  req.auth.api_in = document.getElementById("auth-in").value;
  req.pre_request_script = document.getElementById("pre-script").value;
  req.test_script = document.getElementById("test-script").value;
  req.mock_enabled = document.getElementById("mock-enabled").checked;
  req.mock_status = Number(document.getElementById("mock-status").value || 200);
  req.mock_delay_ms = Number(document.getElementById("mock-delay").value || 0);
  req.mock_body = document.getElementById("mock-body").value;
  req.description = document.getElementById("req-desc").value;
  if (req.protocol === "grpc") readGrpcEditor(req);
  updateScriptDots(req);
  persist();
  if (req.name !== prevName || req.method !== prevMethod) {
    renderTabs();
    renderTree();
  }
}

function statusClass(code) {
  if (!code) return "s-0";
  return `s-${String(code)[0]}`;
}

function renderResponse(requestId = state.activeId) {
  const data = state.responses[requestId];
  const meta = document.getElementById("resp-meta");
  const bodyEl = document.getElementById("resp-body");
  const headersEl = document.getElementById("resp-headers");
  const testsEl = document.getElementById("resp-tests");
  const consoleEl = document.getElementById("resp-console");
  const testsCount = document.getElementById("tests-count");
  const consoleCount = document.getElementById("console-count");
  if (!data) {
    meta.innerHTML = `<span class="muted">Send a request to see the result</span>`;
    bodyEl.innerHTML = `<div class="muted pad">No response yet.</div>`;
    headersEl.innerHTML = "";
    testsEl.innerHTML = "";
    consoleEl.innerHTML = "";
    testsCount.textContent = "";
    consoleCount.textContent = "";
    return;
  }
  const tests = data.tests || [];
  testsCount.textContent = tests.length ? `(${tests.filter((t) => t.passed).length}/${tests.length})` : "";
  testsCount.className = tests.some((t) => !t.passed) ? "count bad" : "count";
  consoleCount.textContent = (data.logs || []).length ? `(${data.logs.length})` : "";
  testsEl.innerHTML = renderTests(tests);
  consoleEl.innerHTML = renderConsole(data.logs);
  if (data.skipped) {
    meta.innerHTML = `<span class="badge s-3">SKIPPED</span><span>pm.execution.skipRequest() was called</span>`;
    bodyEl.innerHTML = `<div class="muted pad">The pre-request script skipped this request.</div>`;
    headersEl.innerHTML = "";
    return;
  }
  if (data.error && (data.status === null || data.status === undefined)) {
    meta.innerHTML = `<span class="badge s-0">ERR</span><span>${escapeHtml(data.error)}</span><span>${data.time_ms || 0} ms</span>`;
    bodyEl.innerHTML = `<pre>${escapeHtml(data.error)}</pre>`;
    headersEl.innerHTML = "";
    return;
  }
  const size = formatSize(data.size || 0);
  const hdrRows = (rows) =>
    (rows || []).map(([k, v]) => `<div class="hdr-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`).join("");
  if (data.grpc) {
    const ok = data.status === 0;
    meta.innerHTML = `<span class="badge ${ok ? "s-2" : "s-5"}">${escapeHtml(String(data.status))} ${escapeHtml(data.reason || "")}</span>
      ${data.grpc.details ? `<span>${escapeHtml(data.grpc.details)}</span>` : ""}
      <span>${data.time_ms} ms</span><span>${size}</span>${data.grpc.messages != null ? `<span>${data.grpc.messages} msg</span>` : ""}`;
    headersEl.innerHTML =
      `<div class="hdr-group">Response metadata</div>${hdrRows(data.grpc.headers) || `<div class="muted pad">None</div>`}` +
      `<div class="hdr-group">Trailers</div>${hdrRows(data.grpc.trailers) || `<div class="muted pad">None</div>`}`;
    renderBody(data);
    return;
  }
  meta.innerHTML = `<span class="badge ${statusClass(data.status)}">${data.status} ${escapeHtml(data.reason || "")}</span>
    <span>${data.time_ms} ms</span><span>${size}</span>`;
  headersEl.innerHTML = hdrRows(data.headers) || `<div class="muted pad">No headers</div>`;
  renderBody(data);
}

function renderTests(tests) {
  if (!tests || !tests.length) return `<div class="muted pad">No tests ran. Add pm.test(...) in Scripts → Post-response.</div>`;
  const passed = tests.filter((t) => t.passed).length;
  return `<div class="pad">${passed}/${tests.length} passed</div>` + tests.map((t) =>
    `<div class="test-row ${t.passed ? "pass" : "fail"}">
      <strong>${t.skipped ? "SKIP" : t.passed ? "PASS" : "FAIL"}</strong>
      <span>${escapeHtml(t.name)}${t.error ? " — " + escapeHtml(t.error) : ""}</span>
    </div>`
  ).join("");
}

function renderConsole(logs) {
  if (!logs || !logs.length) return `<div class="muted pad">Nothing logged. Use console.log(...) in a script.</div>`;
  return logs
    .map((l) => `<div class="log-row ${escapeHtml(l.level || "log")}">${escapeHtml(l.text ?? String(l))}</div>`)
    .join("");
}

function renderBody(data) {
  const el = document.getElementById("resp-body");
  const text = data.body || "";
  if (state.bodyMode === "raw") {
    el.innerHTML = `<pre>${escapeHtml(text)}</pre>`;
    return;
  }
  if (state.bodyMode === "preview") {
    el.innerHTML = `<iframe class="preview" sandbox="allow-same-origin" srcdoc="${escapeHtml(text)}"></iframe>`;
    return;
  }
  try {
    el.innerHTML = jsonTreeHtml(text);
  } catch {
    el.innerHTML = `<pre>${escapeHtml(text)}</pre>`;
  }
}

function buildUrl(req, vars) {
  let url = interpolate(req.url, vars);
  const params = new URLSearchParams();
  for (const row of req.params || []) {
    if (row.enabled && row.key) params.append(interpolate(row.key, vars), interpolate(row.value || "", vars));
  }
  if (req.auth_type === "apikey" && req.auth.api_in === "query" && req.auth.api_key) {
    params.append(interpolate(req.auth.api_key, vars), interpolate(req.auth.api_value || "", vars));
  }
  let qs = params.toString();
  // In "keep variables" code export, show {{var}} instead of %7B%7Bvar%7D%7D.
  if (vars && vars[RAW_VARS]) qs = qs.replace(/%7B%7B/gi, "{{").replace(/%7D%7D/gi, "}}");
  if (qs) url += (url.includes("?") ? "&" : "?") + qs;
  return url;
}

function encodePairs(text, vars) {
  const params = new URLSearchParams();
  const raw = text || "";
  const parts = raw.includes("\n") ? raw.split(/\r?\n/) : raw.split("&");
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf("=");
    const key = interpolate(index >= 0 ? trimmed.slice(0, index) : trimmed, vars);
    const value = interpolate(index >= 0 ? trimmed.slice(index + 1) : "", vars);
    params.append(key, value);
  }
  return params.toString();
}

function encodeMultipart(text, vars) {
  const boundary = `----YosmanForm${Date.now().toString(16)}`;
  const parts = (text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let body = "";
  for (const part of parts) {
    const index = part.indexOf("=");
    const key = interpolate(index >= 0 ? part.slice(0, index) : part, vars);
    const value = interpolate(index >= 0 ? part.slice(index + 1) : "", vars);
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${key.replace(/"/g, '\\"')}"\r\n\r\n${value}\r\n`;
  }
  body += `--${boundary}--\r\n`;
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function buildHeaders(req, vars) {
  const headers = {};
  for (const row of req.headers || []) {
    if (row.enabled && row.key) headers[interpolate(row.key, vars)] = interpolate(row.value || "", vars);
  }
  if (req.auth_type === "bearer" && req.auth.token) {
    headers.Authorization = `Bearer ${interpolate(req.auth.token, vars)}`;
  }
  if (req.auth_type === "basic") {
    const pair = `${interpolate(req.auth.username || "", vars)}:${interpolate(req.auth.password || "", vars)}`;
    headers.Authorization = `Basic ${btoa(pair)}`;
  }
  if (req.auth_type === "apikey" && req.auth.api_in === "header" && req.auth.api_key) {
    headers[interpolate(req.auth.api_key, vars)] = interpolate(req.auth.api_value || "", vars);
  }
  const contentTypeKey = Object.keys(headers).find((key) => key.toLowerCase() === "content-type");
  if (req.body_type === "json" && !contentTypeKey) {
    headers["Content-Type"] = "application/json";
  }
  if (req.body_type === "urlencoded") {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  if (req.body_type === "formdata" && contentTypeKey) {
    delete headers[contentTypeKey];
  }
  return headers;
}

function buildBody(req, vars) {
  if (req.body_type === "none") return null;
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return null;
  if (req.body_type === "urlencoded") return encodePairs(req.body, vars);
  if (req.body_type === "formdata") return encodeMultipart(req.body, vars);
  return interpolate(req.body || "", vars);
}

function scriptSendRequest(payload) {
  const settings = state.workspace.settings || {};
  return apiSend({
    method: payload.method || "GET",
    url: payload.url,
    headers: payload.headers || {},
    body: payload.body ?? null,
    timeout: settings.timeout || 30,
    follow_redirects: settings.follow_redirects !== false,
    verify: settings.verify_ssl !== false,
  });
}

function scopeSnapshot(collection, envId) {
  return { env: envMap(envId), coll: collectionVarMap(collection), globals: globalsMap() };
}

function mergedVars(snap, options) {
  return { ...snap.globals, ...snap.coll, ...snap.env, ...(options.iterationData || {}) };
}

function scriptContext(req, snap, options, eventName) {
  return {
    environment: snap.env,
    collectionVariables: snap.coll,
    globals: snap.globals,
    iterationData: options.iterationData || {},
    info: {
      requestName: req.name,
      requestId: req.id,
      eventName,
      iteration: options.iteration || 0,
      iterationCount: options.iterationCount || 1,
    },
    sendRequest: scriptSendRequest,
    resolveDynamic: (text) => interpolate(text, {}),
  };
}

let warnedNoEnv = false;
function applyScriptResult(collection, envId, snap, out) {
  const env = envId === undefined ? activeEnv() : envById(envId);
  state.workspace.globals = state.workspace.globals || [];
  if (env) {
    env.variables = env.variables || [];
    applyScopeChanges(env.variables, snap.env, out.env);
  } else if (applyScopeChanges(state.workspace.globals, snap.env, out.env) && !warnedNoEnv) {
    warnedNoEnv = true;
    toast("No environment is active — pm.environment values were saved to Globals");
  }
  if (collection) {
    collection.variables = collection.variables || [];
    applyScopeChanges(collection.variables, snap.coll, out.collectionVars);
  }
  applyScopeChanges(state.workspace.globals, snap.globals, out.globals);
}

function applyHeaderEdits(headers, edits) {
  for (const edit of edits || []) {
    const existing = Object.keys(headers).find((k) => k.toLowerCase() === String(edit.key).toLowerCase());
    if (edit.op === "remove") {
      if (existing) delete headers[existing];
    } else if (existing) {
      headers[existing] = edit.value;
    } else {
      headers[edit.key] = edit.value;
    }
  }
}

function recordHistory(req, url, result) {
  state.workspace.history = [
    {
      id: uid("hist"),
      requestId: req.id,
      name: req.name,
      method: req.method,
      url,
      status: req.protocol === "grpc" ? result.reason || result.status : result.status,
      time_ms: result.time_ms,
      at: new Date().toISOString(),
    },
    ...(state.workspace.history || []),
  ].slice(0, 80);
}

// options: { envId (undefined = active env), iterationData, iteration, iterationCount }
async function executeRequest(req, options = {}) {
  if (req.protocol === "grpc") return executeGrpcRequest(req, options);
  const envId = options.envId;
  const collection = collectionOf(req.id);
  let snap = scopeSnapshot(collection, envId);
  let vars = mergedVars(snap, options);
  const previewBody = buildBody(req, vars);
  const pre = await runUserScript(req.pre_request_script, {
    ...scriptContext(req, snap, options, "prerequest"),
    request: {
      method: req.method,
      url: buildUrl(req, vars),
      headers: buildHeaders(req, vars),
      body: typeof previewBody === "string" ? previewBody : previewBody?.body ?? null,
    },
    response: null,
  });
  applyScriptResult(collection, envId, snap, pre);
  if (pre.skipRequest) {
    persist();
    return { skipped: true, status: null, reason: "Skipped", tests: pre.tests, logs: pre.logs, time_ms: 0, size: 0, url: buildUrl(req, vars), nextRequest: pre.nextRequest };
  }

  snap = scopeSnapshot(collection, envId);
  vars = mergedVars(snap, options);
  const settings = state.workspace.settings || {};
  const headers = buildHeaders(req, vars);
  let body = buildBody(req, vars);
  if (body && typeof body === "object" && body.contentType) {
    headers["Content-Type"] = body.contentType;
    body = body.body;
  }
  applyHeaderEdits(headers, pre.headerEdits);
  const payload = {
    method: req.method,
    url: buildUrl(req, vars),
    headers,
    body,
    timeout: settings.timeout || 30,
    follow_redirects: settings.follow_redirects !== false,
    verify: settings.verify_ssl !== false,
  };
  const result = await apiSend(payload);
  const post = await runUserScript(req.test_script, {
    ...scriptContext(req, snap, options, "test"),
    request: payload,
    response: result,
  });
  applyScriptResult(collection, envId, snap, post);
  persist();
  recordHistory(req, payload.url, result);
  return {
    ...result,
    tests: [...pre.tests, ...post.tests],
    logs: [...pre.logs, ...post.logs],
    url: payload.url,
    request: payload,
    nextRequest: post.nextRequest !== undefined ? post.nextRequest : pre.nextRequest,
  };
}

async function sendActive() {
  const req = currentRequest();
  if (!req || state.sending) return;
  readEditor();
  state.sending = true;
  const btn = document.getElementById("btn-send");
  btn.textContent = req.protocol === "grpc" ? "Invoking…" : "Sending…";
  try {
    const result = await executeRequest(req);
    state.responses[req.id] = result;
    renderResponse(req.id);
    if (result.tests && result.tests.length) {
      document.querySelector('[data-rpanel="tests"]').click();
    }
  } catch (err) {
    state.responses[req.id] = { error: err.message, tests: [] };
    renderResponse(req.id);
  } finally {
    state.sending = false;
    btn.textContent = currentRequest()?.protocol === "grpc" ? "Invoke" : "Send";
    refreshVariablesDrawerIfOpen();
  }
}

function setView(name) {
  state.view = name;
  document.querySelectorAll(".view-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === name);
  });
  document.querySelectorAll(".view").forEach((view) => {
    view.classList.toggle("active", view.id === `view-${name}`);
  });
  if (name === "runner") renderRunner();
  if (name === "docs") renderDocs();
  if (name === "mock") renderMock();
  if (name === "envs") renderEnvs();
}

function collectionOptions(selectId) {
  const sel = document.getElementById(selectId);
  sel.innerHTML = state.workspace.collections
    .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
    .join("");
}

function flattenRequests(collection) {
  const list = [];
  walk(collection.children, (node) => {
    if (node.type === "request") list.push(node);
  });
  return list;
}

function renderDocs() {
  collectionOptions("docs-collection");
  const id = document.getElementById("docs-collection").value;
  const collection = state.workspace.collections.find((c) => c.id === id);
  const out = document.getElementById("docs-output");
  if (!collection) {
    out.innerHTML = "";
    return;
  }
  const env = activeEnv();
  let html = `<h1>${escapeHtml(collection.name)}</h1>
    <p>${escapeHtml(collection.description || "")}</p>
    <p class="muted">Active environment: ${escapeHtml(env?.name || "none")}</p>`;
  walk(collection.children, (node) => {
    if (node.type === "folder") {
      html += `<h2>${escapeHtml(node.name)}</h2>`;
      return;
    }
    if (node.type !== "request") return;
    html += `<article class="docs-endpoint">
      <div><span class="method ${node.method}">${node.method}</span> <strong>${escapeHtml(node.name)}</strong></div>
      <code class="url">${escapeHtml(node.url)}${node.protocol === "grpc" && node.grpc?.service ? ` · ${escapeHtml(node.grpc.service)}/${escapeHtml(node.grpc.method)}` : ""}</code>
      <p>${escapeHtml(node.description || "No description.")}</p>
      ${node.auth_type && node.auth_type !== "none" ? `<p>Auth: ${escapeHtml(node.auth_type)}</p>` : ""}
      ${node.body_type !== "none" && node.body ? `<pre>${escapeHtml(node.body)}</pre>` : ""}
      ${node.test_script ? `<p class="muted">Includes automated tests.</p>` : ""}
      <button type="button" class="btn small try-btn" data-try="${node.id}">Open in builder</button>
    </article>`;
  });
  out.innerHTML = html;
}

function renderMock() {
  const board = document.getElementById("mock-board");
  board.innerHTML = state.workspace.collections
    .map((col) => {
      const routes = [];
      walk(col.children, (node) => {
        if (node.type === "request" && node.mock_enabled) routes.push(node);
      });
      const base = `${location.origin}/mock/${col.id}`;
      return `<article class="mock-card">
        <h3>${escapeHtml(col.name)}</h3>
        <p>Base URL <code>${escapeHtml(base)}</code>
          <button type="button" class="btn small ghost" data-copy="${escapeHtml(base)}">Copy</button></p>
        ${
          routes.length
            ? routes
                .map((r) => {
                  const path = mockPathHint(r.url, col.id);
                  return `<div class="hdr-row">
                    <span class="method ${r.method}">${r.method}</span>
                    <span><code>${escapeHtml(base + path)}</code> → ${r.mock_status}
                      <button class="btn small ghost" data-try="${r.id}">Try</button></span>
                  </div>`;
                })
                .join("")
            : `<p class="muted">No mocked requests. Enable Mock on a request in the builder.</p>`
        }
      </article>`;
    })
    .join("");
}

function mockPathHint(url, collectionId) {
  const interpolated = interpolate(url, envMap());
  try {
    const parsed = new URL(interpolated, location.origin);
    const prefix = `/mock/${collectionId}`;
    let path = parsed.pathname;
    if (path.startsWith(prefix)) path = path.slice(prefix.length) || "/";
    return path.startsWith("/") ? path : `/${path}`;
  } catch {
    return "/";
  }
}

function renderEnvs() {
  const list = document.getElementById("env-list");
  const selected = state.selectedEnvId || state.workspace.active_environment_id;
  state.selectedEnvId = selected;
  list.innerHTML = (state.workspace.environments || [])
    .map(
      (env) =>
        `<li class="${env.id === selected ? "active" : ""}" data-env="${env.id}">${escapeHtml(env.name)}${
          env.id === state.workspace.active_environment_id ? " · active" : ""
        }</li>`
    )
    .join("");
  const env = state.workspace.environments.find((e) => e.id === selected);
  if (!env) return;
  document.getElementById("env-name").value = env.name;
  if (!env.variables.length) env.variables.push(kv());
  const last = env.variables[env.variables.length - 1];
  if (last.key || last.value) env.variables.push(kv());
  renderKv("env-vars", env.variables, "env");
}

function currentEnv() {
  return state.workspace.environments.find((e) => e.id === state.selectedEnvId);
}

function renderHistory() {
  const list = document.getElementById("history-list");
  const items = state.workspace.history || [];
  list.innerHTML = items.length
    ? items
        .map(
          (h) => `<div class="hist-item" data-hist="${h.requestId}">
            <div><span class="method ${h.method}">${h.method}</span> ${escapeHtml(h.name)}
              <span class="badge ${statusClass(h.status)}">${h.status || "ERR"}</span></div>
            <div class="hist-url">${escapeHtml(h.url)}</div>
          </div>`
        )
        .join("")
    : `<p class="muted pad">No requests sent yet.</p>`;
}

function hideMenu() {
  document.getElementById("ctx-menu").classList.add("hidden");
}

function showMenu(x, y, kind, id) {
  const menu = document.getElementById("ctx-menu");
  const items = [];
  if (kind === "collection") {
    items.push(
      ["New request", "new-req"],
      ["New gRPC request", "new-grpc"],
      ["New folder", "new-folder"],
      ["Import cURL", "import-curl"],
      "-",
      ["Run collection", "run"],
      ["Duplicate", "dup"],
      ["Rename", "rename"],
      "-",
      ["Export (Postman v2.1)", "export-postman"],
      ["Export (Yosman JSON)", "export"],
      "-",
      ["Delete", "delete"]
    );
  } else if (kind === "folder") {
    items.push(
      ["New request", "new-req"],
      ["New gRPC request", "new-grpc"],
      ["New folder", "new-folder"],
      ["Import cURL", "import-curl"],
      "-",
      ["Run folder", "run"],
      ["Duplicate", "dup"],
      ["Rename", "rename"],
      "-",
      ["Delete", "delete"]
    );
  } else {
    items.push(
      ["Duplicate", "dup"],
      ["Save as…", "save-as"],
      ["Generate code…", "code"],
      ["Copy as cURL", "copy-curl"],
      ["Rename", "rename"],
      "-",
      ["Delete", "delete"]
    );
  }
  menu.innerHTML = items
    .map((item) =>
      item === "-"
        ? `<hr />`
        : `<button data-ctx="${item[1]}" data-kind="${kind}" data-id="${id}" class="${item[1] === "delete" ? "danger" : ""}">${item[0]}</button>`
    )
    .join("");
  menu.classList.remove("hidden");
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 8))}px`;
}

function containerFor(kind, id) {
  if (kind === "collection") return state.workspace.collections.find((c) => c.id === id) || null;
  const loc = locate(id);
  return loc && loc.node.type === "folder" ? loc.node : null;
}

function addRequestTo(targetId, kind, req = emptyRequest()) {
  const container = containerFor(kind, targetId);
  if (!container) return;
  container.children = container.children || [];
  container.children.push(req);
  state.collapsed.delete(container.id);
  persist();
  setView("builder");
  openRequest(req.id);
}

function cloneNodeTree(node) {
  const copy = JSON.parse(JSON.stringify(node));
  copy.id = uid(copy.type === "folder" ? "fld" : "req");
  if (copy.type === "folder") reassignIds(copy.children);
  return copy;
}

function handleContext(act, kind, id) {
  if (act === "new-req") addRequestTo(id, kind);
  if (act === "new-grpc") addRequestTo(id, kind, emptyGrpcRequest());
  if (act === "import-curl") openCurlModal("", { id, kind });
  if (act === "run") {
    if (kind === "collection") openRunner(id);
    else {
      const loc = locate(id);
      if (loc) openRunner(loc.collection.id, id);
    }
  }
  if (act === "new-folder") {
    const name = prompt("Folder name", "Folder");
    if (!name) return;
    const container = containerFor(kind, id);
    if (!container) return;
    container.children = container.children || [];
    container.children.push({ id: uid("fld"), type: "folder", name, children: [] });
    state.collapsed.delete(container.id);
    persist();
    renderTree();
  }
  if (act === "rename") {
    const loc = kind === "collection"
      ? { node: state.workspace.collections.find((c) => c.id === id) }
      : locate(id);
    const name = prompt("Name", loc.node.name);
    if (!name) return;
    loc.node.name = name;
    persist();
    renderTree();
    renderTabs();
    if (currentRequest()?.id === id) loadEditor();
  }
  if (act === "dup") {
    if (kind === "collection") {
      const index = state.workspace.collections.findIndex((c) => c.id === id);
      if (index < 0) return;
      const source = state.workspace.collections[index];
      const copy = cloneCollection(source, uniqueImportedName(`${source.name} copy`, state.workspace.collections.map((c) => c.name)));
      state.workspace.collections.splice(index + 1, 0, copy);
      persist();
      renderTree();
      toast(`Duplicated collection as "${copy.name}" (${plural(countRequests(copy.children), "request")})`);
      return;
    }
    const info = locateParentInfo(id);
    if (!info) return;
    const copy = cloneNodeTree(info.array[info.index]);
    copy.name = `${copy.name} copy`;
    info.array.splice(info.index + 1, 0, copy);
    persist();
    if (copy.type === "request") openRequest(copy.id);
    else renderTree();
  }
  if (act === "export") {
    const col = state.workspace.collections.find((c) => c.id === id);
    download(`${safeFileName(col.name)}.yosman.json`, JSON.stringify(col, null, 2));
  }
  if (act === "export-postman") {
    const col = state.workspace.collections.find((c) => c.id === id);
    const { data, skipped } = exportPostmanCollection(col);
    download(`${safeFileName(col.name)}.postman_collection.json`, JSON.stringify(data, null, 2));
    if (skipped.length) toast(`Exported — ${plural(skipped.length, "gRPC request")} left out (Postman v2.1 can't hold gRPC)`);
  }
  if (act === "save-as") {
    const loc = locate(id);
    if (loc && loc.node.type === "request") openSaveAsModal(loc.node);
  }
  if (act === "code") {
    const loc = locate(id);
    if (loc && loc.node.type === "request") openCodeModal(loc.node);
  }
  if (act === "copy-curl") {
    const loc = locate(id);
    if (loc && loc.node.type === "request") copyRequestAsCurl(loc.node);
  }
  if (act === "delete") {
    if (!confirm("Delete this item?")) return;
    if (kind === "collection") {
      state.workspace.collections = state.workspace.collections.filter((c) => c.id !== id);
    } else {
      for (const col of state.workspace.collections) removeNode(col.children, id);
    }
    state.openIds = state.openIds.filter((item) => locate(item));
    if (!state.activeId || !locate(state.activeId)) state.activeId = state.openIds[0] || null;
    persist();
    renderTree();
    renderTabs();
    loadEditor();
    renderResponse();
  }
}

function download(filename, text) {
  const blob = new Blob([text], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

function curlTargets() {
  const targets = [];
  for (const collection of state.workspace.collections) {
    targets.push({ id: collection.id, kind: "collection", label: collection.name });
    walk(collection.children, (node) => {
      if (node.type === "folder") {
        targets.push({ id: node.id, kind: "folder", label: `${collection.name} / ${node.name}` });
      }
    });
  }
  return targets;
}

function populateTargetSelect(select, selectedValue) {
  const targets = curlTargets();
  select.innerHTML = targets
    .map(
      (item) =>
        `<option value="${item.kind}:${item.id}" ${`${item.kind}:${item.id}` === selectedValue ? "selected" : ""}>${escapeHtml(item.label)}</option>`
    )
    .join("");
  return targets;
}

function openCurlModal(command = "", target = null) {
  if (!curlTargets().length) {
    state.workspace.collections.push({
      id: uid("col"),
      name: "Imported cURL",
      description: "",
      children: [],
    });
    persist();
    renderTree();
  }
  const nextTargets = curlTargets();
  const loc = state.activeId ? locate(state.activeId) : null;
  const selected = target
    ? `${target.kind}:${target.id}`
    : loc
      ? `collection:${loc.collection.id}`
      : `${nextTargets[0].kind}:${nextTargets[0].id}`;
  populateTargetSelect(document.getElementById("curl-target"), selected);
  document.getElementById("curl-input").value = command || "";
  document.getElementById("curl-modal").classList.remove("hidden");
  document.getElementById("curl-input").focus();
}

function closeCurlModal() {
  document.getElementById("curl-modal").classList.add("hidden");
}

function insertRequestNode(req, targetValue) {
  const [kind, id] = String(targetValue || "").split(":");
  if (kind === "folder") {
    const loc = locate(id);
    if (!loc || loc.node.type !== "folder") throw new Error("Folder not found");
    loc.node.children = loc.node.children || [];
    loc.node.children.push(req);
  } else {
    const collection =
      state.workspace.collections.find((col) => col.id === id) || state.workspace.collections[0];
    if (!collection) throw new Error("No collection to import into");
    collection.children.push(req);
  }
  persist();
  renderTree();
  setView("builder");
  openRequest(req.id);
}

function importCurlCommand() {
  const command = document.getElementById("curl-input").value;
  const req = parseCurl(command);
  insertRequestNode(req, document.getElementById("curl-target").value);
  closeCurlModal();
  toast(`Imported cURL: ${req.method} ${req.name}`);
}

async function copyRequestAsCurl(req) {
  if (!req) return;
  const command = req.protocol === "grpc" ? grpcurlCommand(req, resolveVarsFor(req)) : requestToCurl(req, resolveVarsFor(req));
  try {
    await navigator.clipboard.writeText(command);
    toast("Copied as cURL");
  } catch {
    toast("Couldn't copy — clipboard unavailable");
  }
}

let saveAsSourceId = null;

function openSaveAsModal(node) {
  if (!curlTargets().length) {
    toast("Create a collection first");
    return;
  }
  saveAsSourceId = node.id;
  const parentInfo = locateParentInfo(node.id);
  const defaultTarget = parentInfo
    ? `${parentInfo.parentNode.type === "folder" ? "folder" : "collection"}:${parentInfo.parentNode.id}`
    : null;
  const targets = populateTargetSelect(document.getElementById("saveas-target"), defaultTarget);
  if (!defaultTarget && targets[0]) {
    document.getElementById("saveas-target").value = `${targets[0].kind}:${targets[0].id}`;
  }
  const nameInput = document.getElementById("saveas-name");
  nameInput.value = `${node.name} copy`;
  document.getElementById("saveas-modal").classList.remove("hidden");
  nameInput.focus();
  nameInput.select();
}

function closeSaveAsModal() {
  document.getElementById("saveas-modal").classList.add("hidden");
  saveAsSourceId = null;
}

function confirmSaveAs() {
  const loc = saveAsSourceId ? locate(saveAsSourceId) : null;
  if (!loc || loc.node.type !== "request") {
    closeSaveAsModal();
    return;
  }
  const name = document.getElementById("saveas-name").value.trim();
  if (!name) {
    toast("Enter a name");
    return;
  }
  const targetValue = document.getElementById("saveas-target").value;
  const copy = JSON.parse(JSON.stringify(loc.node));
  copy.id = uid("req");
  copy.name = name;
  try {
    insertRequestNode(copy, targetValue);
    closeSaveAsModal();
    toast(`Saved as "${name}"`);
  } catch (err) {
    toast(err.message);
  }
}

function bind() {
  const methodSel = document.getElementById("req-method");
  methodSel.innerHTML = METHODS.map((m) => `<option>${m}</option>`).join("");

  document.querySelectorAll(".view-btn").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.view));
  });
  document.getElementById("env-select").addEventListener("change", (e) => {
    state.workspace.active_environment_id = e.target.value || null;
    persist();
    refreshVariablesDrawerIfOpen();
    if (state.view === "envs") renderEnvs();
  });
  document.getElementById("tree-search").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderTree();
  });
  document.getElementById("tree").addEventListener("click", (e) => {
    const menuBtn = e.target.closest("[data-act='menu']");
    if (menuBtn) {
      e.preventDefault();
      e.stopPropagation();
      const rect = menuBtn.getBoundingClientRect();
      showMenu(rect.left, rect.bottom + 4, menuBtn.dataset.kind, menuBtn.dataset.id);
      return;
    }
    const target = e.target.closest("[data-act]");
    if (!target) return;
    const { act, id } = target.dataset;
    if (act === "toggle") {
      if (state.collapsed.has(id)) state.collapsed.delete(id);
      else state.collapsed.add(id);
      renderTree();
    }
    if (act === "open") openRequest(id);
  });
  bindTreeDragDrop();
  document.getElementById("tabs").addEventListener("click", (e) => {
    const close = e.target.closest("[data-act='close-tab']");
    if (close) {
      e.stopPropagation();
      closeTab(close.dataset.id);
      return;
    }
    const tab = e.target.closest("[data-act='tab']");
    if (tab) openRequest(tab.dataset.id);
  });
  document.getElementById("btn-send").addEventListener("click", sendActive);
  document.getElementById("btn-save").addEventListener("click", () => persist(true).then(() => toast("Workspace saved")));
  document.getElementById("btn-save-as").addEventListener("click", () => {
    const req = currentRequest();
    if (req) openSaveAsModal(req);
  });
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      sendActive();
    }
    if (e.key === "Escape") {
      closeCodeModal();
      closeImportModal();
      hideMenu();
    }
  });

  document.getElementById("req-subtabs").addEventListener("click", (e) => {
    const tab = e.target.closest(".subtab");
    if (tab) selectSubtab(tab.dataset.panel);
  });
  document.getElementById("resp-subtabs").addEventListener("click", (e) => {
    const tab = e.target.closest(".subtab");
    if (!tab) return;
    document.querySelectorAll("#resp-subtabs .subtab").forEach((t) => t.classList.toggle("active", t === tab));
    document.getElementById("resp-body").classList.toggle("hidden", tab.dataset.rpanel !== "body");
    document.getElementById("resp-headers").classList.toggle("hidden", tab.dataset.rpanel !== "headers");
    document.getElementById("resp-tests").classList.toggle("hidden", tab.dataset.rpanel !== "tests");
    document.getElementById("resp-console").classList.toggle("hidden", tab.dataset.rpanel !== "console");
    document.getElementById("resp-toolbar").classList.toggle("hidden", tab.dataset.rpanel !== "body");
  });
  document.getElementById("resp-toolbar").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-body-mode]");
    if (!chip) return;
    state.bodyMode = chip.dataset.bodyMode;
    document.querySelectorAll("#resp-toolbar .chip").forEach((c) => c.classList.toggle("active", c === chip));
    const data = state.responses[state.activeId];
    if (data) renderBody(data);
  });
  document.getElementById("resp-body").addEventListener("click", (e) => {
    const toggle = e.target.closest("[data-j-toggle]");
    if (!toggle) return;
    toggle.closest(".j-node")?.classList.toggle("collapsed");
  });

  const editorRoot = document.getElementById("builder-body");
  editorRoot.addEventListener("input", (e) => {
    if (e.target.dataset.kv) {
      const req = currentRequest();
      if (!req) return;
      const field = e.target.dataset.kv;
      const rows = kvRows(req, field);
      const row = rows[Number(e.target.dataset.i)];
      const key = e.target.dataset.f;
      row[key] = key === "enabled" ? e.target.checked : e.target.value;
      const grew = ensureKvTail(rows);
      persist();
      if (grew) {
        const i = e.target.dataset.i;
        const f = e.target.dataset.f;
        renderKv(kvTbody(field), rows, field);
        document.querySelector(`[data-kv="${field}"][data-i="${i}"][data-f="${f}"]`)?.focus();
      }
      return;
    }
    readEditor();
    if (e.target.id === "auth-type") showAuthBoxes(e.target.value);
  });
  editorRoot.addEventListener("change", (e) => {
    if (e.target.dataset.kv && e.target.dataset.f === "enabled") {
      editorRoot.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (e.target.id === "auth-type") {
      readEditor();
      showAuthBoxes(e.target.value);
    }
    if (e.target.id === "body-type" || e.target.id === "req-method") readEditor();
  });
  editorRoot.addEventListener("click", (e) => {
    const del = e.target.closest("[data-del-kv]");
    if (!del) return;
    const kind = del.dataset.delKv;
    const index = Number(del.dataset.i);
    if (kind === "env") {
      currentEnv().variables.splice(index, 1);
      persist();
      renderEnvs();
      return;
    }
    const req = currentRequest();
    const rows = kvRows(req, kind);
    rows.splice(index, 1);
    ensureKvTail(rows);
    persist();
    renderKv(kvTbody(kind), rows, kind);
  });

  document.getElementById("btn-pretty-json").addEventListener("click", () => {
    try {
      document.getElementById("req-body").value = JSON.stringify(
        JSON.parse(document.getElementById("req-body").value),
        null,
        2
      );
      readEditor();
    } catch {
      toast("Body is not valid JSON");
    }
  });

  document.getElementById("btn-new-collection").addEventListener("click", () => {
    const name = prompt("Collection name", "New collection");
    if (!name) return;
    const req = emptyRequest("Untitled");
    state.workspace.collections.push({
      id: uid("col"),
      name,
      description: "",
      children: [req],
    });
    persist();
    renderTree();
    openRequest(req.id);
  });
  document.getElementById("btn-export-ws").addEventListener("click", () => {
    download("yosman-workspace.json", JSON.stringify(state.workspace, null, 2));
  });

  document.getElementById("btn-import-curl").addEventListener("click", () => openCurlModal());
  document.getElementById("btn-close-curl").addEventListener("click", closeCurlModal);
  document.getElementById("btn-cancel-curl").addEventListener("click", closeCurlModal);
  document.getElementById("btn-curl-import").addEventListener("click", () => {
    try {
      importCurlCommand();
    } catch (err) {
      toast(err.message);
    }
  });
  document.getElementById("curl-input").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      try {
        importCurlCommand();
      } catch (err) {
        toast(err.message);
      }
    }
    if (e.key === "Escape") closeCurlModal();
  });
  document.getElementById("curl-modal").addEventListener("click", (e) => {
    if (e.target.id === "curl-modal") closeCurlModal();
  });
  document.getElementById("btn-close-saveas").addEventListener("click", closeSaveAsModal);
  document.getElementById("btn-cancel-saveas").addEventListener("click", closeSaveAsModal);
  document.getElementById("btn-saveas-confirm").addEventListener("click", confirmSaveAs);
  document.getElementById("saveas-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      confirmSaveAs();
    }
    if (e.key === "Escape") closeSaveAsModal();
  });
  document.getElementById("saveas-modal").addEventListener("click", (e) => {
    if (e.target.id === "saveas-modal") closeSaveAsModal();
  });
  document.getElementById("req-url").addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text") || "";
    if (!looksLikeCurl(text)) return;
    e.preventDefault();
    const loc = state.activeId ? locate(state.activeId) : null;
    openCurlModal(text, loc ? { id: loc.collection.id, kind: "collection" } : null);
  });
  bindRunner();
  bindGrpc();
  bindVariablesDrawer();
  bindVarPopover();
  bindCodeModal();
  bindImport();
  bindScripts();
  document.getElementById("docs-collection").addEventListener("change", renderDocs);
  document.getElementById("btn-print-docs").addEventListener("click", () => window.print());
  document.getElementById("docs-output").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-try]");
    if (!btn) return;
    setView("builder");
    openRequest(btn.dataset.try);
  });
  document.getElementById("mock-board").addEventListener("click", (e) => {
    const copy = e.target.closest("[data-copy]");
    if (copy) {
      navigator.clipboard.writeText(copy.dataset.copy);
      toast("Copied mock URL");
    }
    const tryBtn = e.target.closest("[data-try]");
    if (tryBtn) {
      setView("builder");
      openRequest(tryBtn.dataset.try);
    }
  });

  document.getElementById("btn-new-env").addEventListener("click", () => {
    const env = { id: uid("env"), name: "New environment", variables: [kv("baseUrl", "http://localhost:3000")] };
    state.workspace.environments.push(env);
    state.selectedEnvId = env.id;
    persist();
    renderEnvs();
    renderEnvSelect();
  });
  document.getElementById("env-list").addEventListener("click", (e) => {
    const li = e.target.closest("[data-env]");
    if (!li) return;
    state.selectedEnvId = li.dataset.env;
    renderEnvs();
  });
  document.getElementById("env-name").addEventListener("input", (e) => {
    const env = currentEnv();
    if (!env) return;
    env.name = e.target.value;
    persist();
    renderEnvSelect();
    const li = document.querySelector(`#env-list [data-env="${env.id}"]`);
    if (li) {
      li.textContent = `${env.name}${env.id === state.workspace.active_environment_id ? " · active" : ""}`;
    }
  });
  document.getElementById("env-vars").addEventListener("input", (e) => {
    if (!e.target.dataset.kv) return;
    const env = currentEnv();
    const row = env.variables[Number(e.target.dataset.i)];
    const key = e.target.dataset.f;
    row[key] = key === "enabled" ? e.target.checked : e.target.value;
    const grew = ensureKvTail(env.variables);
    persist();
    if (grew) renderKv("env-vars", env.variables, "env");
  });
  document.getElementById("env-vars").addEventListener("click", (e) => {
    const del = e.target.closest("[data-del-kv='env']");
    if (!del) return;
    currentEnv().variables.splice(Number(del.dataset.i), 1);
    persist();
    renderEnvs();
  });
  document.getElementById("btn-import-env").addEventListener("click", () => openImportModal("file"));
  document.getElementById("btn-use-env").addEventListener("click", () => {
    const env = currentEnv();
    if (!env) return;
    state.workspace.active_environment_id = env.id;
    persist();
    renderEnvs();
    renderEnvSelect();
    refreshVariablesDrawerIfOpen();
    toast(`Active environment: ${env.name}`);
  });
  document.getElementById("btn-dup-env").addEventListener("click", () => {
    const env = currentEnv();
    if (!env) return;
    const copy = JSON.parse(JSON.stringify(env));
    copy.id = uid("env");
    copy.name = uniqueImportedName(`${env.name} copy`, state.workspace.environments.map((e) => e.name));
    state.workspace.environments.push(copy);
    state.selectedEnvId = copy.id;
    persist();
    renderEnvs();
    renderEnvSelect();
  });
  document.getElementById("btn-export-env").addEventListener("click", () => {
    const env = currentEnv();
    if (!env) return;
    download(`${safeFileName(env.name)}.postman_environment.json`, JSON.stringify(exportPostmanEnvironment(env), null, 2));
  });
  document.getElementById("btn-del-env").addEventListener("click", () => {
    if (state.workspace.environments.length < 2) {
      toast("Keep at least one environment");
      return;
    }
    if (!confirm("Delete this environment?")) return;
    const id = state.selectedEnvId;
    state.workspace.environments = state.workspace.environments.filter((e) => e.id !== id);
    if (state.workspace.active_environment_id === id) {
      state.workspace.active_environment_id = state.workspace.environments[0].id;
    }
    state.selectedEnvId = state.workspace.active_environment_id;
    persist();
    renderEnvs();
    renderEnvSelect();
  });

  document.getElementById("btn-history").addEventListener("click", () => {
    renderHistory();
    document.getElementById("history-drawer").classList.remove("hidden");
    document.getElementById("drawer-backdrop").classList.remove("hidden");
  });
  document.getElementById("btn-close-history").addEventListener("click", closeHistory);
  document.getElementById("drawer-backdrop").addEventListener("click", () => {
    closeHistory();
    closeVariablesDrawer();
  });
  document.getElementById("history-list").addEventListener("click", (e) => {
    const item = e.target.closest("[data-hist]");
    if (!item) return;
    closeHistory();
    setView("builder");
    openRequest(item.dataset.hist);
  });

  document.getElementById("btn-variables").addEventListener("click", () => {
    renderVariablesDrawer();
    document.getElementById("variables-drawer").classList.remove("hidden");
    document.getElementById("drawer-backdrop").classList.remove("hidden");
  });
  document.getElementById("btn-close-variables").addEventListener("click", closeVariablesDrawer);
  document.getElementById("ctx-menu").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-ctx]");
    if (!btn) return;
    handleContext(btn.dataset.ctx, btn.dataset.kind, btn.dataset.id);
    hideMenu();
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#ctx-menu") && !e.target.closest("[data-act='menu']")) hideMenu();
  });

  const splitter = document.getElementById("splitter");
  const sidebar = document.getElementById("sidebar");
  splitter.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const onMove = (ev) => {
      sidebar.style.width = `${Math.max(200, Math.min(480, ev.clientX))}px`;
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  const vSplitter = document.getElementById("v-splitter");
  const reqLayout = document.getElementById("req-layout");
  const reqEditor = document.getElementById("req-editor");
  vSplitter.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const layoutTop = reqLayout.getBoundingClientRect().top;
    const maxHeight = reqLayout.clientHeight - 160 - vSplitter.offsetHeight;
    const onMove = (ev) => {
      const height = ev.clientY - layoutTop;
      reqEditor.style.height = `${Math.max(160, Math.min(maxHeight, height))}px`;
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
}

function closeHistory() {
  document.getElementById("history-drawer").classList.add("hidden");
  document.getElementById("drawer-backdrop").classList.add("hidden");
}

// ---- Variables drawer (double-click to edit) ----------------------------------

function varScopeRows(scope) {
  if (scope === "env") {
    const env = activeEnv();
    if (!env) return null;
    env.variables = env.variables || [];
    return env.variables;
  }
  if (scope === "col") {
    const req = currentRequest();
    const collection = req ? collectionOf(req.id) : null;
    if (!collection) return null;
    collection.variables = collection.variables || [];
    return collection.variables;
  }
  state.workspace.globals = state.workspace.globals || [];
  return state.workspace.globals;
}

let pendingNewVar = null;

function varTableHtml(rows, scope) {
  const body = (rows || [])
    .map((row, i) => {
      const isPending = pendingNewVar && pendingNewVar.scope === scope && pendingNewVar.index === i;
      if (!row.key && !row.value && !isPending) return "";
      return `<tr class="${row.enabled === false ? "off" : ""}">
        <td class="vt-check"><input type="checkbox" data-vscope="${scope}" data-i="${i}" ${row.enabled !== false ? "checked" : ""} title="Enabled" /></td>
        <td class="var-cell var-key" data-vscope="${scope}" data-i="${i}" data-f="key" title="Double-click to edit">${row.key ? escapeHtml(row.key) : `<span class="muted">(no name)</span>`}</td>
        <td class="var-cell" data-vscope="${scope}" data-i="${i}" data-f="value" title="Double-click to edit">${row.value !== "" && row.value != null ? escapeHtml(row.value) : `<span class="muted">empty</span>`}</td>
        <td class="vt-del"><button type="button" class="del-row" data-vdel="${scope}" data-i="${i}" title="Delete">×</button></td>
      </tr>`;
    })
    .join("");
  return `${body}<tr><td colspan="4"><button type="button" class="link-btn" data-vadd="${scope}">+ Add variable</button></td></tr>`;
}

function renderVariablesDrawer() {
  const env = activeEnv();
  document.getElementById("var-env-title").textContent = env ? `Environment — ${env.name}` : "Environment — none active";
  document.getElementById("var-env-body").innerHTML = env
    ? varTableHtml(env.variables, "env")
    : `<tr><td class="muted">Pick an environment in the header to see its variables.</td></tr>`;

  const req = currentRequest();
  const collection = req ? collectionOf(req.id) : null;
  const colHint = document.getElementById("var-col-hint");
  if (collection) {
    document.getElementById("var-col-title").textContent = `Collection — ${collection.name}`;
    document.getElementById("var-col-body").innerHTML = varTableHtml(collection.variables || [], "col");
    colHint.classList.add("hidden");
  } else {
    document.getElementById("var-col-title").textContent = "Collection";
    document.getElementById("var-col-body").innerHTML = "";
    colHint.classList.remove("hidden");
  }
  document.getElementById("var-glob-body").innerHTML = varTableHtml(state.workspace.globals || [], "glob");
}

function refreshVariablesDrawerIfOpen() {
  if (!document.getElementById("variables-drawer").classList.contains("hidden")) {
    renderVariablesDrawer();
  }
}

function closeVariablesDrawer() {
  document.getElementById("variables-drawer").classList.add("hidden");
  document.getElementById("drawer-backdrop").classList.add("hidden");
}

function startVarCellEdit(cell) {
  if (cell.querySelector("input")) return;
  const rows = varScopeRows(cell.dataset.vscope);
  const row = rows?.[Number(cell.dataset.i)];
  if (!row) return;
  const field = cell.dataset.f;
  const input = document.createElement("input");
  input.type = "text";
  input.spellcheck = false;
  input.className = "var-edit";
  input.value = row[field] ?? "";
  cell.innerHTML = "";
  cell.appendChild(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const index = Number(cell.dataset.i);
    const wasPending = pendingNewVar && pendingNewVar.scope === cell.dataset.vscope && pendingNewVar.index === index;
    pendingNewVar = null;
    if (save && input.value !== (row[field] ?? "")) {
      row[field] = input.value;
      persist();
    }
    if (!row.key && !row.value) {
      rows.splice(index, 1);
      if (!wasPending) persist();
    } else if (wasPending && field === "key" && save) {
      // New variable: continue straight to its value.
      renderVariablesDrawer();
      const next = document.querySelector(`.var-cell[data-vscope="${cell.dataset.vscope}"][data-i="${index}"][data-f="value"]`);
      if (next) startVarCellEdit(next);
      return;
    }
    renderVariablesDrawer();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    } else if (e.key === "Tab" && field === "key") {
      e.preventDefault();
      const scope = cell.dataset.vscope;
      const index = cell.dataset.i;
      finish(true);
      const next = document.querySelector(`.var-cell[data-vscope="${scope}"][data-i="${index}"][data-f="value"]`);
      if (next && !next.querySelector("input")) startVarCellEdit(next);
    }
  });
  input.addEventListener("blur", () => finish(true));
}

function bindVariablesDrawer() {
  const drawer = document.getElementById("variables-drawer");
  drawer.addEventListener("dblclick", (e) => {
    const cell = e.target.closest(".var-cell");
    if (cell) startVarCellEdit(cell);
  });
  drawer.addEventListener("change", (e) => {
    if (!e.target.dataset.vscope) return;
    const rows = varScopeRows(e.target.dataset.vscope);
    const row = rows?.[Number(e.target.dataset.i)];
    if (!row) return;
    row.enabled = e.target.checked;
    persist();
    renderVariablesDrawer();
  });
  drawer.addEventListener("click", (e) => {
    const del = e.target.closest("[data-vdel]");
    if (del) {
      const rows = varScopeRows(del.dataset.vdel);
      if (!rows) return;
      rows.splice(Number(del.dataset.i), 1);
      persist();
      renderVariablesDrawer();
      return;
    }
    const add = e.target.closest("[data-vadd]");
    if (add) {
      const scope = add.dataset.vadd;
      const rows = varScopeRows(scope);
      if (!rows) return;
      // Drop trailing blank rows, then add a fresh one to edit.
      while (rows.length && !rows[rows.length - 1].key && !rows[rows.length - 1].value) rows.pop();
      rows.push(kv("", ""));
      pendingNewVar = { scope, index: rows.length - 1 };
      renderVariablesDrawer();
      const cell = document.querySelector(`.var-cell[data-vscope="${scope}"][data-i="${rows.length - 1}"][data-f="key"]`);
      if (cell) startVarCellEdit(cell);
    }
  });
}

// ---- {{variable}} quick edit popover --------------------------------------------

const BUILTIN_VARS = new Set(["origin", "$timestamp", "$isoTimestamp", "$guid", "$randomInt"]);
let varPopover = null;

function varNameAt(text, pos) {
  const re = /\{\{\s*([^}]+?)\s*\}\}/g;
  let match;
  while ((match = re.exec(text))) {
    if (pos >= match.index && pos <= match.index + match[0].length) return match[1];
  }
  return null;
}

function findVariable(name, req) {
  const env = activeEnv();
  const collection = req ? collectionOf(req.id) : null;
  const scopes = [
    ["env", env?.variables, env ? `Environment · ${env.name}` : ""],
    ["col", collection?.variables, collection ? `Collection · ${collection.name}` : ""],
    ["glob", state.workspace.globals, "Globals"],
  ];
  for (const [scope, rows, label] of scopes) {
    const row = (rows || []).find((r) => r.key === name && r.enabled !== false);
    if (row) return { scope, label, value: row.value ?? "" };
  }
  return null;
}

function openVarPopover(name, x, y) {
  const req = currentRequest();
  const pop = document.getElementById("var-popover");
  const nameEl = document.getElementById("var-pop-name");
  const scopeEl = document.getElementById("var-pop-scope");
  const valueEl = document.getElementById("var-pop-value");
  const target = document.getElementById("var-pop-target");
  nameEl.textContent = `{{${name}}}`;
  if (BUILTIN_VARS.has(name)) {
    scopeEl.textContent = "Built-in dynamic variable";
    valueEl.value = interpolate(`{{${name}}}`, {});
    valueEl.disabled = true;
    target.classList.add("hidden");
    document.getElementById("btn-var-pop-save").classList.add("hidden");
  } else {
    const found = findVariable(name, req);
    scopeEl.textContent = found ? found.label : "Unresolved — not defined yet";
    valueEl.value = found ? found.value : "";
    valueEl.disabled = false;
    const options = [];
    if (activeEnv()) options.push(["env", `Environment · ${activeEnv().name}`]);
    if (req && collectionOf(req.id)) options.push(["col", `Collection · ${collectionOf(req.id).name}`]);
    options.push(["glob", "Globals"]);
    target.innerHTML = options.map(([v, l]) => `<option value="${v}">Save to ${escapeHtml(l)}</option>`).join("");
    target.value = found ? found.scope : options[0][0];
    target.classList.remove("hidden");
    document.getElementById("btn-var-pop-save").classList.remove("hidden");
  }
  varPopover = { name };
  pop.classList.remove("hidden");
  const rect = pop.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(x - 20, window.innerWidth - rect.width - 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(y + 14, window.innerHeight - rect.height - 8))}px`;
  if (!valueEl.disabled) {
    valueEl.focus();
    valueEl.select();
  }
}

function closeVarPopover() {
  document.getElementById("var-popover").classList.add("hidden");
  varPopover = null;
}

function saveVarPopover() {
  if (!varPopover) return;
  const scope = document.getElementById("var-pop-target").value;
  const value = document.getElementById("var-pop-value").value;
  if (setVariable(scope, varPopover.name, value, currentRequest())) {
    toast(`Saved {{${varPopover.name}}}`);
    refreshVariablesDrawerIfOpen();
  }
  closeVarPopover();
}

function bindVarPopover() {
  document.getElementById("builder-body").addEventListener("dblclick", (e) => {
    const el = e.target;
    if (!(el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && (el.type === "text" || el.type === "url" || !el.getAttribute("type"))))) return;
    const name = varNameAt(el.value, el.selectionStart ?? 0);
    if (!name) return;
    e.preventDefault();
    openVarPopover(name, e.clientX, e.clientY);
  });
  document.getElementById("btn-var-pop-save").addEventListener("click", saveVarPopover);
  document.getElementById("btn-var-pop-cancel").addEventListener("click", closeVarPopover);
  document.getElementById("var-pop-value").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveVarPopover();
    }
    if (e.key === "Escape") closeVarPopover();
  });
  document.addEventListener("mousedown", (e) => {
    if (varPopover && !e.target.closest("#var-popover")) closeVarPopover();
  });
}

// ---- Code generation dialog ---------------------------------------------------

let codeRequestId = null;

function lastCodeLanguage() {
  try {
    return localStorage.getItem("yosman.codeLang") || "curl";
  } catch {
    return "curl";
  }
}

function openCodeModal(req) {
  if (!req) return;
  readEditor();
  codeRequestId = req.id;
  const sel = document.getElementById("code-lang");
  if (req.protocol === "grpc") {
    sel.innerHTML = `<option value="grpcurl">grpcurl</option>`;
  } else {
    sel.innerHTML = CODEGEN_LANGUAGES.map((l) => `<option value="${l.id}">${escapeHtml(l.label)}</option>`).join("");
    const last = lastCodeLanguage();
    sel.value = CODEGEN_LANGUAGES.some((l) => l.id === last) ? last : "curl";
  }
  renderCode();
  document.getElementById("code-modal").classList.remove("hidden");
}

function renderCode() {
  const loc = codeRequestId ? locate(codeRequestId) : null;
  const out = document.getElementById("code-output");
  if (!loc) {
    out.textContent = "";
    return;
  }
  const resolve = document.getElementById("code-resolve").checked;
  const vars = resolve ? resolveVarsFor(loc.node) : { [RAW_VARS]: true };
  try {
    out.textContent = generateCode(document.getElementById("code-lang").value, loc.node, vars);
  } catch (err) {
    out.textContent = `Could not generate code: ${err.message}`;
  }
}

function closeCodeModal() {
  document.getElementById("code-modal").classList.add("hidden");
  codeRequestId = null;
}

function bindCodeModal() {
  document.getElementById("btn-code").addEventListener("click", () => openCodeModal(currentRequest()));
  document.getElementById("btn-close-code").addEventListener("click", closeCodeModal);
  document.getElementById("code-modal").addEventListener("click", (e) => {
    if (e.target.id === "code-modal") closeCodeModal();
  });
  document.getElementById("code-lang").addEventListener("change", (e) => {
    try {
      if (e.target.value !== "grpcurl") localStorage.setItem("yosman.codeLang", e.target.value);
    } catch {
      /* storage unavailable */
    }
    renderCode();
  });
  document.getElementById("code-resolve").addEventListener("change", renderCode);
  document.getElementById("btn-code-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(document.getElementById("code-output").textContent);
      toast("Copied to clipboard");
    } catch {
      toast("Couldn't copy — clipboard unavailable");
    }
  });
}

// ---- Import dialog --------------------------------------------------------------

const importState = { candidates: [], errors: [] };

function openImportModal(tab = "file") {
  resetImport();
  setImportTab(tab);
  document.getElementById("import-modal").classList.remove("hidden");
}

function closeImportModal() {
  document.getElementById("import-modal").classList.add("hidden");
}

function resetImport() {
  importState.candidates = [];
  importState.errors = [];
  document.getElementById("import-raw").value = "";
  document.getElementById("import-link").value = "";
  renderImportPreview();
}

function setImportTab(tab) {
  document.querySelectorAll("#import-tabs .subtab").forEach((t) => t.classList.toggle("active", t.dataset.importTab === tab));
  document.querySelectorAll("[data-import-pane]").forEach((p) => p.classList.toggle("hidden", p.dataset.importPane !== tab));
  if (tab === "raw") document.getElementById("import-raw").focus();
  if (tab === "link") document.getElementById("import-link").focus();
}

async function addImportSources(sources) {
  for (const source of sources) {
    try {
      const parsed = await parseImportText(source.text, source.name);
      for (const candidate of analyzeImport(parsed, source.name)) {
        if (candidate.type === "error") importState.errors.push({ name: candidate.name, error: candidate.summary });
        else importState.candidates.push({ ...candidate, checked: true });
      }
    } catch (err) {
      importState.errors.push({ name: source.name || "Pasted text", error: err.message });
    }
  }
  renderImportPreview();
}

const IMPORT_TYPE_LABEL = { collection: "Collection", environment: "Environment", workspace: "Workspace", globals: "Globals", request: "Request" };

function renderImportPreview() {
  const box = document.getElementById("import-preview");
  const items = document.getElementById("import-items");
  const { candidates, errors } = importState;
  box.classList.toggle("hidden", !candidates.length && !errors.length);
  items.innerHTML =
    candidates
      .map(
        (c, i) => `<label class="import-item">
          <input type="checkbox" data-import-i="${i}" ${c.checked ? "checked" : ""} />
          <span class="import-type t-${c.type}">${IMPORT_TYPE_LABEL[c.type] || c.type}</span>
          <span class="import-name">${escapeHtml(c.name)}<small>${escapeHtml(c.format)} · ${escapeHtml(c.summary)}${c.source ? ` · ${escapeHtml(c.source)}` : ""}</small></span>
        </label>`
      )
      .join("") +
    errors.map((e) => `<div class="import-error"><strong>${escapeHtml(e.name)}</strong> — ${escapeHtml(e.error)}</div>`).join("");

  const checked = candidates.filter((c) => c.checked);
  const hasColVars = checked.some((c) => c.type === "collection" && (c.collection.variables || []).some((r) => r.key));
  const hasEnv = checked.some((c) => c.type === "environment");
  const hasWs = checked.some((c) => c.type === "workspace");
  const hasReq = checked.some((c) => c.type === "request");
  document.getElementById("opt-vars-env-row").classList.toggle("hidden", !hasColVars);
  document.getElementById("opt-activate-row").classList.toggle("hidden", !hasEnv && !(hasColVars && document.getElementById("opt-vars-env").checked));
  document.getElementById("opt-ws-row").classList.toggle("hidden", !hasWs);
  document.getElementById("opt-target-row").classList.toggle("hidden", !hasReq);
  if (hasReq && !document.getElementById("opt-target").options.length) {
    const loc = state.activeId ? locate(state.activeId) : null;
    populateTargetSelect(document.getElementById("opt-target"), loc ? `collection:${loc.collection.id}` : null);
  }
  const btn = document.getElementById("btn-import-confirm");
  btn.disabled = !checked.length;
  btn.textContent = checked.length > 1 ? `Import ${checked.length} items` : "Import";
}

async function readDroppedEntries(dataTransfer) {
  const files = [];
  const readEntry = (entry) =>
    new Promise((resolve) => {
      if (entry.isFile) {
        entry.file((file) => {
          files.push(file);
          resolve();
        }, () => resolve());
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const all = [];
        const readBatch = () =>
          reader.readEntries(async (batch) => {
            if (!batch.length) {
              await Promise.all(all.map(readEntry));
              resolve();
            } else {
              all.push(...batch);
              readBatch();
            }
          }, () => resolve());
        readBatch();
      } else resolve();
    });
  const entries = [...(dataTransfer.items || [])].map((item) => item.webkitGetAsEntry && item.webkitGetAsEntry()).filter(Boolean);
  if (entries.length) await Promise.all(entries.map(readEntry));
  else files.push(...(dataTransfer.files || []));
  return files.filter((f) => /\.(json|ya?ml|txt|sh)$/i.test(f.name) || !/\.[a-z0-9]+$/i.test(f.name));
}

async function importFiles(files) {
  const big = files.filter((f) => f.size > 50 * 1024 * 1024);
  for (const f of big) importState.errors.push({ name: f.name, error: "File is larger than 50 MB" });
  const sources = await Promise.all(files.filter((f) => f.size <= 50 * 1024 * 1024).map(async (f) => ({ name: f.name, text: await f.text() })));
  if (!sources.length && !big.length) {
    toast("No importable files found (.json, .yaml, .yml)");
    return;
  }
  await addImportSources(sources);
}

async function importFromLink() {
  const url = document.getElementById("import-link").value.trim();
  if (!/^https?:\/\//i.test(url)) {
    toast("Enter an http(s) URL");
    return;
  }
  const btn = document.getElementById("btn-import-link");
  btn.disabled = true;
  btn.textContent = "Fetching…";
  try {
    const res = await apiSend({ method: "GET", url, headers: { Accept: "application/json, application/yaml, text/yaml, */*" }, body: null, timeout: 30, follow_redirects: true, verify: true });
    if (res.error && !res.status) throw new Error(res.error);
    if (res.status >= 400) throw new Error(`The server answered ${res.status} ${res.reason || ""}`);
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop() || url);
    await addImportSources([{ name, text: res.body || "" }]);
  } catch (err) {
    importState.errors.push({ name: url, error: err.message });
    renderImportPreview();
  } finally {
    btn.disabled = false;
    btn.textContent = "Fetch";
  }
}

function confirmImport() {
  const selected = importState.candidates.filter((c) => c.checked);
  if (!selected.length) return;
  if (selected.some((c) => c.type === "workspace") && document.querySelector('input[name="opt-ws"]:checked')?.value === "replace") {
    if (!confirm("Replace the whole workspace? Your current collections and environments will be removed.")) return;
  }
  const result = applyImportCandidates(selected, {
    varsAsEnv: document.getElementById("opt-vars-env").checked,
    activateEnv: document.getElementById("opt-activate").checked,
    workspaceMode: document.querySelector('input[name="opt-ws"]:checked')?.value || "merge",
    requestTarget: document.getElementById("opt-target").value,
  });
  persist(true);
  closeImportModal();
  renderAll();
  if (state.view !== "builder") setView(state.view);
  if (result.firstRequestId) {
    setView("builder");
    openRequest(result.firstRequestId);
  }
  const parts = [];
  if (result.replaced) parts.push("workspace replaced");
  if (result.collections) parts.push(plural(result.collections, "collection"));
  if (result.environments) parts.push(plural(result.environments, "environment"));
  if (result.requests) parts.push(plural(result.requests, "request"));
  if (selected.some((c) => c.type === "globals")) parts.push("globals");
  toast(`Imported ${parts.join(", ") || "nothing"}`);
}

function bindImport() {
  document.getElementById("btn-import").addEventListener("click", () => openImportModal("file"));
  document.getElementById("btn-close-import").addEventListener("click", closeImportModal);
  document.getElementById("btn-cancel-import").addEventListener("click", closeImportModal);
  document.getElementById("btn-import-clear").addEventListener("click", resetImport);
  document.getElementById("btn-import-confirm").addEventListener("click", () => {
    try {
      confirmImport();
    } catch (err) {
      toast(err.message);
    }
  });
  document.getElementById("import-modal").addEventListener("click", (e) => {
    if (e.target.id === "import-modal") closeImportModal();
  });
  document.getElementById("import-tabs").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-import-tab]");
    if (tab) setImportTab(tab.dataset.importTab);
  });
  document.getElementById("btn-import-browse").addEventListener("click", () => document.getElementById("import-file").click());
  document.getElementById("import-file").addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (files.length) await importFiles(files);
  });
  const drop = document.getElementById("import-drop");
  drop.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    drop.classList.remove("over");
    await importFiles(await readDroppedEntries(e.dataTransfer));
  });
  document.getElementById("btn-import-raw").addEventListener("click", async () => {
    const text = document.getElementById("import-raw").value;
    if (!text.trim()) {
      toast("Paste something to import");
      return;
    }
    await addImportSources([{ name: "Pasted text", text }]);
  });
  document.getElementById("btn-import-link").addEventListener("click", importFromLink);
  document.getElementById("import-link").addEventListener("keydown", (e) => {
    if (e.key === "Enter") importFromLink();
  });
  document.getElementById("import-items").addEventListener("change", (e) => {
    const i = e.target.dataset.importI;
    if (i === undefined) return;
    importState.candidates[Number(i)].checked = e.target.checked;
    renderImportPreview();
  });
  document.getElementById("opt-vars-env").addEventListener("change", renderImportPreview);

  // Dropping files anywhere on the window opens the import dialog.
  const overlay = document.getElementById("drop-overlay");
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    depth += 1;
    if (document.getElementById("import-modal").classList.contains("hidden")) overlay.classList.remove("hidden");
  });
  window.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) overlay.classList.add("hidden");
  });
  window.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener("drop", async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    overlay.classList.add("hidden");
    if (e.target.closest && e.target.closest("#import-drop")) return;
    const files = await readDroppedEntries(e.dataTransfer);
    if (document.getElementById("import-modal").classList.contains("hidden")) openImportModal("file");
    await importFiles(files);
  });
}

// ---- Script editor: tabs, snippets, tab key ------------------------------------------

const SCRIPT_SNIPPETS = {
  pre: [
    ["Set an environment variable", 'pm.environment.set("variable_key", "variable_value");'],
    ["Set a collection variable", 'pm.collectionVariables.set("variable_key", "variable_value");'],
    ["Set a global variable", 'pm.globals.set("variable_key", "variable_value");'],
    ["Get a variable", 'const value = pm.variables.get("variable_key");'],
    ["Add / replace a request header", 'pm.request.headers.upsert({ key: "X-Request-Id", value: pm.variables.replaceIn("{{$guid}}") });'],
    ["Store a timestamp", 'pm.environment.set("timestamp", Date.now());'],
    [
      "Send a request (fetch a token)",
      `pm.sendRequest({
  url: pm.variables.replaceIn("{{baseUrl}}/auth/token"),
  method: "POST",
  header: { "Content-Type": "application/json" },
  body: { mode: "raw", raw: JSON.stringify({ username: "user", password: "secret" }) }
}, (err, res) => {
  if (err) { console.error(err); return; }
  pm.environment.set("accessToken", res.json().accessToken);
});`,
    ],
    ["Log a variable", 'console.log(pm.variables.get("variable_key"));'],
    ["Skip this request", "pm.execution.skipRequest();"],
  ],
  post: [
    ["Status code is 200", 'pm.test("Status code is 200", () => {\n  pm.response.to.have.status(200);\n});'],
    ["Response time is below 500 ms", 'pm.test("Response time is below 500 ms", () => {\n  pm.expect(pm.response.responseTime).to.be.below(500);\n});'],
    ["Body contains a string", 'pm.test("Body contains string", () => {\n  pm.expect(pm.response.text()).to.include("string_you_want_to_search");\n});'],
    ["JSON value check", 'pm.test("JSON value check", () => {\n  const json = pm.response.json();\n  pm.expect(json.value).to.eql(100);\n});'],
    ["Content-Type header is present", 'pm.test("Content-Type is present", () => {\n  pm.response.to.have.header("Content-Type");\n});'],
    ["Successful POST (201 or 202)", 'pm.test("Successful POST request", () => {\n  pm.expect(pm.response.code).to.be.oneOf([201, 202]);\n});'],
    ["Save a JSON value to the environment", 'const json = pm.response.json();\npm.environment.set("token", json.token);'],
    ["Save a JSON value to the collection", 'const json = pm.response.json();\npm.collectionVariables.set("token", json.token);'],
    ["gRPC status is OK", 'pm.test("gRPC status is OK", () => {\n  pm.expect(pm.response.code).to.equal(0);\n});'],
    ["Log the response", "console.log(pm.response.json());"],
    ["Runner: go to a request next", 'pm.execution.setNextRequest("Request name");'],
  ],
};

let activeScript = "pre";

function scriptTextarea() {
  return document.getElementById(activeScript === "pre" ? "pre-script" : "test-script");
}

function renderSnippets() {
  document.getElementById("snippet-list").innerHTML = SCRIPT_SNIPPETS[activeScript]
    .map(([label], i) => `<button type="button" class="snippet" data-snippet="${i}">${escapeHtml(label)}</button>`)
    .join("");
}

function selectScript(kind) {
  activeScript = kind;
  document.querySelectorAll(".script-tab").forEach((t) => t.classList.toggle("active", t.dataset.script === kind));
  document.getElementById("pre-script").classList.toggle("hidden", kind !== "pre");
  document.getElementById("test-script").classList.toggle("hidden", kind !== "post");
  renderSnippets();
}

function insertIntoTextarea(el, text) {
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  const before = el.value.slice(0, start);
  const prefix = before && !before.endsWith("\n") ? "\n" : "";
  el.setRangeText(prefix + text + "\n", start, end, "end");
  el.focus();
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function bindScripts() {
  document.querySelector(".script-nav").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-script]");
    if (tab) selectScript(tab.dataset.script);
  });
  document.getElementById("snippet-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-snippet]");
    if (!btn) return;
    insertIntoTextarea(scriptTextarea(), SCRIPT_SNIPPETS[activeScript][Number(btn.dataset.snippet)][1]);
  });
  // Tab inserts two spaces in code editors instead of moving focus.
  document.getElementById("builder-body").addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || e.shiftKey || !(e.target instanceof HTMLTextAreaElement) || !e.target.classList.contains("code-area")) return;
    e.preventDefault();
    e.target.setRangeText("  ", e.target.selectionStart, e.target.selectionEnd, "end");
    e.target.dispatchEvent(new Event("input", { bubbles: true }));
  });
  selectScript("pre");
}

function renderAll() {
  renderEnvSelect();
  renderTree();
  renderTabs();
  loadEditor();
  renderResponse();
}

function hideSplash() {
  const splash = document.getElementById("splash");
  if (!splash) return;
  splash.classList.add("fade");
  setTimeout(() => splash.remove(), 500);
}

async function init() {
  bind();
  try {
    state.workspace = await apiGetWorkspace();
    const first = [];
    walk(state.workspace.collections[0]?.children || [], (n) => {
      if (n.type === "request" && !first.length) first.push(n.id);
    });
    if (first[0]) {
      state.openIds = [first[0]];
      state.activeId = first[0];
    }
    renderAll();
  } catch (err) {
    toast(err.message);
  } finally {
    setTimeout(hideSplash, 800);
  }
}

init();
