// Collection runner: pick a collection (or folder), choose and order the
// requests, set environment / iterations / delay / data file, then run with
// live per-request results that can be filtered, expanded and exported.

const RUNNER_MAX_ITERATIONS = 999999999;
const RUNNER_MAX_ROWS = 2000;

const runner = {
  collectionId: null,
  scopeFolderId: null,
  order: [], // request ids in run order
  selected: new Set(),
  data: [],
  dataName: "",
  running: false,
  stopRequested: false,
  results: [],
  filter: "all",
  stats: null,
  startedAt: 0,
  finishedAt: 0,
  totalPlanned: 0,
};

function runnerCollection() {
  return state.workspace.collections.find((c) => c.id === runner.collectionId) || null;
}

// Requests of a collection with a "Folder / Sub" path label, in tree order.
function runnerRequestList(collection) {
  const list = [];
  const visit = (nodes, path) => {
    for (const node of nodes || []) {
      if (node.type === "folder") visit(node.children, [...path, node.name]);
      else if (node.type === "request") list.push({ node, path: path.join(" / "), folderPath: path });
    }
  };
  visit(collection?.children, []);
  return list;
}

function folderRequestIds(folderId) {
  const loc = locate(folderId);
  const ids = [];
  if (loc && loc.node.type === "folder") {
    walk(loc.node.children, (node) => {
      if (node.type === "request") ids.push(node.id);
    });
  }
  return ids;
}

function resetRunnerOrder(folderId = null) {
  const collection = runnerCollection();
  const all = runnerRequestList(collection).map((item) => item.node.id);
  runner.order = all;
  runner.scopeFolderId = folderId;
  const wanted = folderId ? new Set(folderRequestIds(folderId)) : null;
  runner.selected = new Set(all.filter((id) => !wanted || wanted.has(id)));
}

function syncRunnerOrder() {
  // Keep the user's ordering but drop deleted requests and append new ones.
  const collection = runnerCollection();
  const current = runnerRequestList(collection).map((item) => item.node.id);
  const known = new Set(current);
  const kept = runner.order.filter((id) => known.has(id));
  const added = current.filter((id) => !kept.includes(id));
  runner.order = [...kept, ...added];
  for (const id of added) runner.selected.add(id);
  for (const id of [...runner.selected]) if (!known.has(id)) runner.selected.delete(id);
}

// Opens the runner preselected on a collection, or a folder inside it.
function openRunner(collectionId, folderId = null) {
  runner.collectionId = collectionId;
  resetRunnerOrder(folderId);
  setView("runner");
}

function renderRunner() {
  const sel = document.getElementById("runner-collection");
  const collections = state.workspace.collections || [];
  if (!runner.collectionId || !collections.some((c) => c.id === runner.collectionId)) {
    runner.collectionId = collections[0]?.id || null;
    resetRunnerOrder();
  } else {
    syncRunnerOrder();
  }
  sel.innerHTML = collections
    .map((c) => `<option value="${c.id}" ${c.id === runner.collectionId ? "selected" : ""}>${escapeHtml(c.name)}</option>`)
    .join("");

  const envSel = document.getElementById("runner-env");
  const activeId = state.workspace.active_environment_id;
  envSel.innerHTML =
    `<option value="">No environment</option>` +
    (state.workspace.environments || [])
      .map((env) => `<option value="${env.id}" ${env.id === activeId ? "selected" : ""}>${escapeHtml(env.name)}</option>`)
      .join("");

  renderRunnerOrder();
  renderRunnerData();
  renderRunnerSummary();
  renderRunnerResults();
}

function renderRunnerOrder() {
  const list = document.getElementById("runner-order");
  const collection = runnerCollection();
  const byId = new Map(runnerRequestList(collection).map((item) => [item.node.id, item]));
  if (!collection) {
    list.innerHTML = `<li class="muted pad">Create a collection first.</li>`;
    return;
  }
  if (!runner.order.length) {
    list.innerHTML = `<li class="muted pad">This collection has no requests.</li>`;
    return;
  }
  list.innerHTML = runner.order
    .map((id) => {
      const item = byId.get(id);
      if (!item) return "";
      const req = item.node;
      const checked = runner.selected.has(id);
      return `<li class="runner-order-item${checked ? "" : " off"}" draggable="true" data-run-id="${id}">
        <span class="grip" title="Drag to reorder">⋮⋮</span>
        <input type="checkbox" data-run-check="${id}" ${checked ? "checked" : ""} />
        <span class="method ${escapeHtml(req.method)}">${escapeHtml(req.method)}</span>
        <span class="runner-order-name">${escapeHtml(req.name)}${item.path ? `<small>${escapeHtml(item.path)}</small>` : ""}</span>
      </li>`;
    })
    .join("");
  const count = runner.order.filter((id) => runner.selected.has(id)).length;
  document.getElementById("runner-order-count").textContent = `${count} of ${runner.order.length} selected`;
}

function renderRunnerData() {
  document.getElementById("runner-data-name").textContent = runner.dataName
    ? `${runner.dataName} · ${plural(runner.data.length, "row")}`
    : "No data file";
  document.getElementById("runner-data-clear").classList.toggle("hidden", !runner.dataName);
}

function clampRunnerIterations() {
  const input = document.getElementById("runner-iterations");
  let value = Math.floor(Number(input.value));
  if (!Number.isFinite(value) || value < 1) value = 1;
  if (value > RUNNER_MAX_ITERATIONS) value = RUNNER_MAX_ITERATIONS;
  input.value = value;
  return value;
}

function clampRunnerDelay() {
  const input = document.getElementById("runner-delay");
  let value = Math.floor(Number(input.value));
  if (!Number.isFinite(value) || value < 0) value = 0;
  if (value > 600000) value = 600000;
  input.value = value;
  return value;
}

// ---- Data files -------------------------------------------------------------

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const src = String(text).replace(/^﻿/, "");
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  const nonEmpty = rows.filter((r) => r.some((cell) => cell !== ""));
  if (!nonEmpty.length) return [];
  const header = nonEmpty[0].map((h) => h.trim());
  return nonEmpty.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

function parseRunnerData(text, filename) {
  const trimmed = String(text || "").trim();
  if (/\.json$/i.test(filename) || /^[[{]/.test(trimmed)) {
    const data = JSON.parse(trimmed);
    const rows = Array.isArray(data) ? data : [data];
    return rows.map((row) =>
      Object.fromEntries(
        Object.entries(row || {}).map(([k, v]) => [k, v !== null && typeof v === "object" ? JSON.stringify(v) : String(v ?? "")])
      )
    );
  }
  return parseCsv(text);
}

// ---- Running ----------------------------------------------------------------

function sleepUnlessStopped(ms) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (runner.stopRequested || Date.now() - started >= ms) resolve();
      else setTimeout(tick, Math.min(100, ms));
    };
    tick();
  });
}

function snapshotVariables(collection, envId) {
  const env = (state.workspace.environments || []).find((e) => e.id === envId);
  return {
    env: env ? JSON.parse(JSON.stringify(env.variables || [])) : null,
    envId,
    collection: JSON.parse(JSON.stringify(collection.variables || [])),
    globals: JSON.parse(JSON.stringify(state.workspace.globals || [])),
  };
}

function restoreVariables(collection, snap) {
  const env = (state.workspace.environments || []).find((e) => e.id === snap.envId);
  if (env && snap.env) env.variables = snap.env;
  collection.variables = snap.collection;
  state.workspace.globals = snap.globals;
}

function newRunnerStats() {
  return { requests: 0, passedRequests: 0, failedRequests: 0, skipped: 0, testsPassed: 0, testsFailed: 0, totalTime: 0 };
}

async function runSelectedCollection() {
  if (runner.running) return;
  const collection = runnerCollection();
  if (!collection) return;
  const byId = new Map(runnerRequestList(collection).map((item) => [item.node.id, item.node]));
  const queue = runner.order.filter((id) => runner.selected.has(id) && byId.has(id)).map((id) => byId.get(id));
  if (!queue.length) {
    toast("Select at least one request to run");
    return;
  }
  const iterations = clampRunnerIterations();
  const delay = clampRunnerDelay();
  const envId = document.getElementById("runner-env").value || null;
  const stopOnFail = document.getElementById("runner-stop-on-fail").checked;
  const keepVars = document.getElementById("runner-keep-vars").checked;
  const snap = keepVars ? null : snapshotVariables(collection, envId);

  runner.running = true;
  runner.stopRequested = false;
  runner.results = [];
  runner.stats = newRunnerStats();
  runner.startedAt = Date.now();
  runner.finishedAt = 0;
  runner.totalPlanned = Math.min(iterations * queue.length, Number.MAX_SAFE_INTEGER);
  runner.status = "running";
  runner.currentLabel = "";
  document.getElementById("runner-results").innerHTML = "";
  toggleRunnerControls(true);
  renderRunnerSummary();

  let stopped = false;
  let failedEarly = false;
  outer: for (let iter = 0; iter < iterations; iter += 1) {
    const iterationData = runner.data.length ? runner.data[iter % runner.data.length] : {};
    let index = 0;
    let guard = 0;
    while (index < queue.length) {
      if (runner.stopRequested) {
        stopped = true;
        break outer;
      }
      const req = queue[index];
      runner.currentLabel = `${iterations > 1 ? `Iteration ${iter + 1}/${iterations} · ` : ""}${req.name}`;
      renderRunnerSummary();
      let result;
      try {
        result = await executeRequest(req, { envId, iterationData, iteration: iter, iterationCount: iterations });
      } catch (err) {
        result = { error: err.message, tests: [], logs: [], status: null, time_ms: 0 };
      }
      state.responses[req.id] = result;
      recordRunnerResult(req, result, iter);
      if (stopOnFail && !runnerResultOk(req, result) && !result.skipped) {
        failedEarly = true;
        break outer;
      }

      // pm.setNextRequest / postman.setNextRequest flow control.
      let next = index + 1;
      if (result.nextRequest === null) break;
      if (typeof result.nextRequest === "string") {
        const target = queue.findIndex((r) => r.name === result.nextRequest || r.id === result.nextRequest);
        if (target >= 0) next = target;
        guard += 1;
        if (guard > 10000) break; // runaway loop protection within one iteration
      }
      index = next;
      if (delay && index < queue.length) await sleepUnlessStopped(delay);
    }
    if (delay && iter < iterations - 1) await sleepUnlessStopped(delay);
  }

  if (snap) restoreVariables(collection, snap);
  persist();
  runner.running = false;
  runner.finishedAt = Date.now();
  runner.status = stopped ? "stopped" : failedEarly ? "failed" : "finished";
  runner.currentLabel = "";
  toggleRunnerControls(false);
  renderRunnerSummary();
  renderRunnerFilterCounts();
  refreshVariablesDrawerIfOpen();
}

function stopRunner() {
  runner.stopRequested = true;
}

function toggleRunnerControls(running) {
  document.getElementById("btn-run-col").disabled = running;
  document.getElementById("btn-run-col").textContent = running ? "Running…" : "Run";
  document.getElementById("btn-stop-run").classList.toggle("hidden", !running);
  for (const id of ["runner-collection", "runner-env", "runner-iterations", "runner-delay", "runner-data-btn"]) {
    document.getElementById(id).disabled = running;
  }
}

function runnerResultOk(req, result) {
  if (result.skipped) return true;
  const testFail = (result.tests || []).some((t) => !t.passed);
  if (req.protocol === "grpc") return result.status === 0 && !testFail && !result.error;
  return Boolean(result.status) && result.status < 400 && !testFail && !result.error;
}

function recordRunnerResult(req, result, iter) {
  const ok = runnerResultOk(req, result);
  const tests = result.tests || [];
  const passedTests = tests.filter((t) => t.passed).length;
  const stats = runner.stats;
  stats.requests += 1;
  if (result.skipped) stats.skipped += 1;
  else if (ok) stats.passedRequests += 1;
  else stats.failedRequests += 1;
  stats.testsPassed += passedTests;
  stats.testsFailed += tests.length - passedTests;
  stats.totalTime += Number(result.time_ms) || 0;
  const entry = {
    index: stats.requests,
    iteration: iter + 1,
    requestId: req.id,
    name: req.name,
    method: req.method,
    protocol: req.protocol || "http",
    ok,
    skipped: Boolean(result.skipped),
    status: result.status,
    reason: result.reason || "",
    time_ms: result.time_ms || 0,
    size: result.size || 0,
    url: result.url || req.url,
    error: result.error || null,
    tests,
    logs: result.logs || [],
    request: result.request || null,
    responseHeaders: result.headers || [],
    body: result.body || "",
  };
  runner.results.push(entry);
  if (runner.results.length > RUNNER_MAX_ROWS) runner.results.shift();
  appendRunnerRow(entry);
  scheduleRunnerSummary();
}

let runnerSummaryQueued = false;
function scheduleRunnerSummary() {
  if (runnerSummaryQueued) return;
  runnerSummaryQueued = true;
  requestAnimationFrame(() => {
    runnerSummaryQueued = false;
    renderRunnerSummary();
    renderRunnerFilterCounts();
  });
}

function formatDuration(ms) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}

function formatSize(bytes) {
  if (!bytes) return "0 B";
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
}

function renderRunnerSummary() {
  const el = document.getElementById("runner-summary");
  const stats = runner.stats;
  const fill = document.getElementById("runner-progress-fill");
  if (!stats) {
    el.innerHTML = `<div class="runner-empty">
      <h3>Ready to run</h3>
      <p class="muted">Pick requests on the left, set iterations or a data file, then press <strong>Run</strong>. Pre-request and post-response scripts run for every request, and variables they set carry over to the next request.</p>
    </div>`;
    fill.style.width = "0%";
    fill.className = "";
    return;
  }
  const elapsed = (runner.finishedAt || Date.now()) - runner.startedAt;
  const avg = stats.requests ? stats.totalTime / stats.requests : 0;
  const pct = runner.totalPlanned ? Math.min(100, (stats.requests / runner.totalPlanned) * 100) : 0;
  fill.style.width = `${runner.running ? pct : 100}%`;
  fill.className = stats.failedRequests ? "has-fail" : "";
  const statusText = runner.running
    ? `Running — ${escapeHtml(runner.currentLabel || "")}`
    : runner.status === "stopped"
      ? "Stopped"
      : runner.status === "failed"
        ? "Stopped on first failure"
        : "Finished";
  el.innerHTML = `<div class="runner-status ${runner.running ? "running" : ""}">${statusText}</div>
    <div class="runner-stats">
      <div><strong>${stats.requests.toLocaleString()}</strong><span>requests${runner.running && runner.totalPlanned ? ` of ${runner.totalPlanned.toLocaleString()}` : ""}</span></div>
      <div class="ok"><strong>${stats.passedRequests.toLocaleString()}</strong><span>passed</span></div>
      <div class="bad"><strong>${stats.failedRequests.toLocaleString()}</strong><span>failed</span></div>
      <div><strong>${stats.testsPassed.toLocaleString()}/${(stats.testsPassed + stats.testsFailed).toLocaleString()}</strong><span>tests passed</span></div>
      <div><strong>${formatDuration(avg)}</strong><span>avg response</span></div>
      <div><strong>${formatDuration(elapsed)}</strong><span>duration</span></div>
    </div>`;
}

function renderRunnerFilterCounts() {
  const all = runner.results.length;
  const passed = runner.results.filter((r) => r.ok).length;
  document.querySelector('[data-run-filter="all"]').textContent = `All ${all}`;
  document.querySelector('[data-run-filter="passed"]').textContent = `Passed ${passed}`;
  document.querySelector('[data-run-filter="failed"]').textContent = `Failed ${all - passed}`;
}

function runnerMatchesFilter(entry) {
  if (runner.filter === "passed") return entry.ok;
  if (runner.filter === "failed") return !entry.ok;
  return true;
}

function runnerRowHtml(entry) {
  const total = entry.tests.length;
  const passed = entry.tests.filter((t) => t.passed).length;
  const statusLabel = entry.skipped
    ? `<span class="badge s-3">SKIPPED</span>`
    : entry.protocol === "grpc"
      ? `<span class="badge ${entry.status === 0 ? "s-2" : "s-5"}">${escapeHtml(entry.reason || (entry.status ?? "ERR"))}</span>`
      : `<span class="badge ${statusClass(entry.status)}">${entry.status || "ERR"} ${escapeHtml(entry.reason || "")}</span>`;
  return `<div class="run-row ${entry.ok ? "pass" : "fail"}" data-run-idx="${entry.index}">
    <span class="run-iter">#${entry.iteration}</span>
    <span class="method ${escapeHtml(entry.method)}">${escapeHtml(entry.method)}</span>
    <span class="run-name">${escapeHtml(entry.name)}<small>${escapeHtml(entry.error || entry.url || "")}</small></span>
    ${statusLabel}
    <span class="run-num">${Math.round(entry.time_ms)} ms</span>
    <span class="run-num">${formatSize(entry.size)}</span>
    <span class="run-tests ${total && passed < total ? "bad" : ""}">${total ? `${passed}/${total} tests` : "no tests"}</span>
  </div>`;
}

function appendRunnerRow(entry) {
  const box = document.getElementById("runner-results");
  if (!runnerMatchesFilter(entry)) return;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.insertAdjacentHTML("beforeend", runnerRowHtml(entry));
  while (box.children.length > RUNNER_MAX_ROWS) box.removeChild(box.firstElementChild);
  if (atBottom) box.scrollTop = box.scrollHeight;
}

function renderRunnerResults() {
  const box = document.getElementById("runner-results");
  const rows = runner.results.filter(runnerMatchesFilter);
  box.innerHTML = rows.length
    ? rows.map(runnerRowHtml).join("")
    : runner.stats
      ? `<p class="muted pad">No ${runner.filter === "all" ? "" : runner.filter + " "}results.</p>`
      : "";
  document.querySelectorAll("[data-run-filter]").forEach((chip) => chip.classList.toggle("active", chip.dataset.runFilter === runner.filter));
  if (runner.stats) renderRunnerFilterCounts();
}

function runnerDetailHtml(entry) {
  const tests = entry.tests.length
    ? entry.tests
        .map((t) => `<div class="test-row ${t.passed ? "pass" : "fail"}"><strong>${t.skipped ? "SKIP" : t.passed ? "PASS" : "FAIL"}</strong><span>${escapeHtml(t.name)}${t.error ? " — " + escapeHtml(t.error) : ""}</span></div>`)
        .join("")
    : `<div class="muted pad">No tests.</div>`;
  const req = entry.request || {};
  const reqHeaders = Object.entries(req.headers || {})
    .map(([k, v]) => `<div class="hdr-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`)
    .join("");
  const respHeaders = (entry.responseHeaders || [])
    .map(([k, v]) => `<div class="hdr-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`)
    .join("");
  let bodyHtml;
  try {
    bodyHtml = entry.body ? jsonTreeHtml(entry.body) : `<div class="muted pad">Empty body</div>`;
  } catch {
    bodyHtml = `<pre>${escapeHtml(entry.body)}</pre>`;
  }
  const logs = entry.logs.length
    ? entry.logs.map((l) => `<div class="log-row ${escapeHtml(l.level || "log")}">${escapeHtml(l.text ?? l)}</div>`).join("")
    : `<div class="muted pad">No console output.</div>`;
  const requestBody = req.body ? `<pre>${escapeHtml(typeof req.body === "string" ? req.body : JSON.stringify(req.body, null, 2))}</pre>` : "";
  return `<div class="run-detail">
    <div class="run-detail-section"><h5>Tests</h5>${tests}</div>
    <div class="run-detail-section"><h5>Request</h5>
      <div class="hdr-row"><span>${escapeHtml(req.method || entry.method)}</span><span>${escapeHtml(req.url || req.target || entry.url)}</span></div>
      ${reqHeaders}${requestBody}
    </div>
    <div class="run-detail-section"><h5>Response headers</h5>${respHeaders || `<div class="muted pad">None</div>`}</div>
    <div class="run-detail-section"><h5>Response body</h5><div class="resp-body run-body">${bodyHtml}</div></div>
    <div class="run-detail-section"><h5>Console</h5>${logs}</div>
  </div>`;
}

function exportRunnerResults() {
  if (!runner.stats) {
    toast("Run the collection first");
    return;
  }
  const collection = runnerCollection();
  const payload = {
    collection: collection?.name,
    startedAt: new Date(runner.startedAt).toISOString(),
    finishedAt: runner.finishedAt ? new Date(runner.finishedAt).toISOString() : null,
    status: runner.status,
    stats: runner.stats,
    results: runner.results.map((r) => ({
      iteration: r.iteration,
      name: r.name,
      method: r.method,
      url: r.url,
      status: r.status,
      reason: r.reason,
      time_ms: r.time_ms,
      size: r.size,
      ok: r.ok,
      skipped: r.skipped,
      error: r.error,
      tests: r.tests,
    })),
  };
  download(`${safeFileName(collection?.name || "run")}.run-results.json`, JSON.stringify(payload, null, 2));
}

function bindRunner() {
  document.getElementById("runner-collection").addEventListener("change", (e) => {
    runner.collectionId = e.target.value;
    resetRunnerOrder();
    renderRunnerOrder();
  });
  document.getElementById("btn-run-col").addEventListener("click", runSelectedCollection);
  document.getElementById("btn-stop-run").addEventListener("click", stopRunner);
  document.getElementById("runner-iterations").addEventListener("change", clampRunnerIterations);
  document.getElementById("runner-delay").addEventListener("change", clampRunnerDelay);
  document.getElementById("runner-select-all").addEventListener("click", () => {
    runner.selected = new Set(runner.order);
    renderRunnerOrder();
  });
  document.getElementById("runner-select-none").addEventListener("click", () => {
    runner.selected = new Set();
    renderRunnerOrder();
  });
  document.getElementById("runner-reset-order").addEventListener("click", () => {
    resetRunnerOrder();
    renderRunnerOrder();
  });

  const order = document.getElementById("runner-order");
  order.addEventListener("change", (e) => {
    const id = e.target.dataset.runCheck;
    if (!id) return;
    if (e.target.checked) runner.selected.add(id);
    else runner.selected.delete(id);
    renderRunnerOrder();
  });
  order.addEventListener("click", (e) => {
    if (e.target.closest("input")) return;
    const item = e.target.closest("[data-run-id]");
    if (!item || runner.running) return;
    const id = item.dataset.runId;
    if (runner.selected.has(id)) runner.selected.delete(id);
    else runner.selected.add(id);
    renderRunnerOrder();
  });
  let dragId = null;
  order.addEventListener("dragstart", (e) => {
    const item = e.target.closest("[data-run-id]");
    if (!item) return;
    dragId = item.dataset.runId;
    item.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragId);
  });
  order.addEventListener("dragover", (e) => {
    if (!dragId) return;
    const item = e.target.closest("[data-run-id]");
    if (!item) return;
    e.preventDefault();
    order.querySelectorAll(".drop-before, .drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after"));
    const rect = item.getBoundingClientRect();
    item.classList.add(e.clientY - rect.top < rect.height / 2 ? "drop-before" : "drop-after");
  });
  order.addEventListener("drop", (e) => {
    if (!dragId) return;
    const item = e.target.closest("[data-run-id]");
    order.querySelectorAll(".drop-before, .drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after"));
    if (!item || item.dataset.runId === dragId) return;
    e.preventDefault();
    const rect = item.getBoundingClientRect();
    const before = e.clientY - rect.top < rect.height / 2;
    const list = runner.order.filter((id) => id !== dragId);
    let at = list.indexOf(item.dataset.runId);
    if (!before) at += 1;
    list.splice(at, 0, dragId);
    runner.order = list;
    dragId = null;
    renderRunnerOrder();
  });
  order.addEventListener("dragend", () => {
    dragId = null;
    order.querySelectorAll(".dragging, .drop-before, .drop-after").forEach((el) => el.classList.remove("dragging", "drop-before", "drop-after"));
  });

  document.getElementById("runner-data-btn").addEventListener("click", () => document.getElementById("runner-data-file").click());
  document.getElementById("runner-data-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const rows = parseRunnerData(await file.text(), file.name);
      if (!rows.length) throw new Error("The data file has no rows");
      runner.data = rows;
      runner.dataName = file.name;
      document.getElementById("runner-iterations").value = rows.length;
      renderRunnerData();
      toast(`Loaded ${plural(rows.length, "row")} — iterations set to ${rows.length}`);
    } catch (err) {
      toast(`Data file: ${err.message}`);
    }
  });
  document.getElementById("runner-data-clear").addEventListener("click", () => {
    runner.data = [];
    runner.dataName = "";
    renderRunnerData();
  });

  document.getElementById("runner-filters").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-run-filter]");
    if (!chip) return;
    runner.filter = chip.dataset.runFilter;
    renderRunnerResults();
  });
  document.getElementById("btn-export-run").addEventListener("click", exportRunnerResults);
  document.getElementById("runner-results").addEventListener("click", (e) => {
    const row = e.target.closest("[data-run-idx]");
    if (!row || e.target.closest(".run-detail")) return;
    const next = row.nextElementSibling;
    if (next && next.classList.contains("run-detail")) {
      next.remove();
      row.classList.remove("open");
      return;
    }
    const entry = runner.results.find((r) => String(r.index) === row.dataset.runIdx);
    if (!entry) return;
    row.classList.add("open");
    row.insertAdjacentHTML("afterend", runnerDetailHtml(entry));
  });
  document.getElementById("runner-results").addEventListener("click", (e) => {
    const toggle = e.target.closest("[data-j-toggle]");
    if (toggle) toggle.closest(".j-node")?.classList.toggle("collapsed");
  });
}
