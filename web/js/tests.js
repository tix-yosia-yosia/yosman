function formatValue(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function typeOfValue(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function includesValue(actual, item) {
  if (typeof actual === "string") return actual.includes(item);
  if (Array.isArray(actual)) return actual.includes(item);
  if (actual && typeof actual === "object") return item in actual;
  return false;
}

function isEmptyValue(actual) {
  if (typeof actual === "string" || Array.isArray(actual)) return actual.length === 0;
  if (actual && typeof actual === "object") return Object.keys(actual).length === 0;
  return !actual;
}

// A small subset of chai's BDD assertion API — enough for the assertions
// that show up in real-world Postman test scripts. Language chains (to, be,
// have, ...) are no-op getters for readability; property assertions (ok,
// true, empty, ...) run the check on access since chai uses them without
// parens; method assertions (equal, above, ...) run on call.
const CHAI_LANGUAGE_CHAINS = ["to", "be", "been", "is", "that", "which", "and", "has", "have", "with", "at", "of", "same", "but", "does"];

function createExpect(actual) {
  const self = { _neg: false };

  for (const name of CHAI_LANGUAGE_CHAINS) {
    Object.defineProperty(self, name, { get: () => self });
  }
  Object.defineProperty(self, "not", {
    get() {
      self._neg = true;
      return self;
    },
  });
  Object.defineProperty(self, "deep", {
    get() {
      self._deep = true;
      return self;
    },
  });

  function assert(pass, message) {
    if (self._neg ? pass : !pass) {
      throw new Error(self._neg ? `not ${message}` : message);
    }
    return self;
  }

  const propertyAssertions = {
    ok: () => assert(Boolean(actual), `expected ${formatValue(actual)} to be truthy`),
    true: () => assert(actual === true, `expected ${formatValue(actual)} to be true`),
    false: () => assert(actual === false, `expected ${formatValue(actual)} to be false`),
    null: () => assert(actual === null, `expected ${formatValue(actual)} to be null`),
    undefined: () => assert(actual === undefined, `expected ${formatValue(actual)} to be undefined`),
    exist: () => assert(actual !== null && actual !== undefined, `expected ${formatValue(actual)} to exist`),
    empty: () => assert(isEmptyValue(actual), `expected ${formatValue(actual)} to be empty`),
    NaN: () => assert(Number.isNaN(actual), `expected ${formatValue(actual)} to be NaN`),
  };
  for (const [name, check] of Object.entries(propertyAssertions)) {
    Object.defineProperty(self, name, { get: check });
  }

  self.eql = (expected) => assert(JSON.stringify(actual) === JSON.stringify(expected), `expected ${formatValue(actual)} to deeply equal ${formatValue(expected)}`);
  self.equal = self.equals = self.eq = (expected) =>
    self._deep ? self.eql(expected) : assert(actual === expected, `expected ${formatValue(actual)} to equal ${formatValue(expected)}`);
  self.a = (type) => assert(typeOfValue(actual) === type, `expected type ${type}, got ${typeOfValue(actual)}`);
  self.an = self.a;
  self.above = (n) => assert(actual > n, `expected ${formatValue(actual)} to be above ${n}`);
  self.below = (n) => assert(actual < n, `expected ${formatValue(actual)} to be below ${n}`);
  self.least = (n) => assert(actual >= n, `expected ${formatValue(actual)} to be at least ${n}`);
  self.most = (n) => assert(actual <= n, `expected ${formatValue(actual)} to be at most ${n}`);
  self.within = (min, max) => assert(actual >= min && actual <= max, `expected ${formatValue(actual)} to be within ${min}..${max}`);
  self.include = self.contain = (item) => assert(includesValue(actual, item), `expected ${formatValue(actual)} to include ${formatValue(item)}`);
  self.property = (name, value) => {
    const has = actual != null && Object.prototype.hasOwnProperty.call(actual, name);
    if (value === undefined) return assert(has, `expected object to have property "${name}"`);
    return assert(has && actual[name] === value, `expected property "${name}" to equal ${formatValue(value)}`);
  };
  self.length = self.lengthOf = (n) =>
    assert(actual != null && actual.length === n, `expected length ${n}, got ${actual ? actual.length : "undefined"}`);
  self.match = (regex) => assert(regex.test(actual), `expected ${formatValue(actual)} to match ${regex}`);
  self.string = (str) => assert(typeof actual === "string" && actual.includes(str), `expected ${formatValue(actual)} to contain ${formatValue(str)}`);
  self.gt = self.greaterThan = self.above;
  self.lt = self.lessThan = self.below;
  self.gte = self.least;
  self.lte = self.most;
  self.oneOf = (list) => assert((list || []).some((item) => (self._deep ? JSON.stringify(item) === JSON.stringify(actual) : item === actual)), `expected ${formatValue(actual)} to be one of ${formatValue(list)}`);
  self.keys = self.key = (...names) => {
    const wanted = names.length === 1 && Array.isArray(names[0]) ? names[0] : names;
    const has = actual != null && typeof actual === "object" && wanted.every((name) => Object.prototype.hasOwnProperty.call(actual, name));
    return assert(has, `expected ${formatValue(actual)} to have keys ${formatValue(wanted)}`);
  };
  self.members = (list) => assert(Array.isArray(actual) && (list || []).every((item) => actual.some((a) => JSON.stringify(a) === JSON.stringify(item))), `expected ${formatValue(actual)} to have members ${formatValue(list)}`);
  self.instanceOf = self.instanceof = (ctor) => assert(actual instanceof ctor, `expected ${formatValue(actual)} to be an instance of ${ctor.name || ctor}`);

  return self;
}

// Mirrors chai-http's response assertions (pm.response.to.have.status(...)),
// which is what real Postman test scripts use to assert on the response.
function createResponseAssertions(response) {
  const headerMap = {};
  for (const [key, value] of response.headers || []) headerMap[String(key).toLowerCase()] = value;
  const contentType = response.content_type || headerMap["content-type"] || "";

  const self = { _neg: false };
  for (const name of CHAI_LANGUAGE_CHAINS) {
    Object.defineProperty(self, name, { get: () => self });
  }
  Object.defineProperty(self, "not", {
    get() {
      self._neg = true;
      return self;
    },
  });

  function assert(pass, message) {
    if (self._neg ? pass : !pass) {
      throw new Error(self._neg ? `not ${message}` : message);
    }
    return self;
  }

  self.status = (code) => assert(response.status === code, `expected response to have status ${code} but got ${response.status}`);
  self.header = (name, value) => {
    const actual = headerMap[String(name).toLowerCase()];
    if (value === undefined) return assert(actual !== undefined, `expected response to have header "${name}"`);
    return assert(actual === value, `expected header "${name}" to equal ${formatValue(value)}, got ${formatValue(actual)}`);
  };

  const statusAssertions = {
    ok: () => assert(response.status >= 200 && response.status < 300, `expected response to be ok but got status ${response.status}`),
    success: () => assert(response.status >= 200 && response.status < 300, `expected a successful response but got status ${response.status}`),
    error: () => assert(response.status >= 400, `expected response to be an error but got status ${response.status}`),
    clientError: () => assert(response.status >= 400 && response.status < 500, `expected a client error but got status ${response.status}`),
    serverError: () => assert(response.status >= 500, `expected a server error but got status ${response.status}`),
    json: () => assert(/json/i.test(contentType), `expected response content-type to be json, got ${formatValue(contentType)}`),
    html: () => assert(/html/i.test(contentType), `expected response content-type to be html, got ${formatValue(contentType)}`),
  };
  for (const [name, check] of Object.entries(statusAssertions)) {
    Object.defineProperty(self, name, { get: check });
  }

  return self;
}

// Response header list that behaves like Postman's HeaderList: header names
// are enumerable keys for plain-object style access, plus case-insensitive
// get()/has() like pm.response.headers.get("Content-Type").
function createHeaderList(pairs) {
  const list = {};
  const lower = {};
  for (const [key, value] of pairs || []) {
    list[key] = value;
    lower[String(key).toLowerCase()] = value;
  }
  Object.defineProperties(list, {
    get: { value: (name) => lower[String(name).toLowerCase()] },
    has: { value: (name) => Object.prototype.hasOwnProperty.call(lower, String(name).toLowerCase()) },
    toObject: { value: () => ({ ...lower }) },
    all: { value: () => (pairs || []).map(([key, value]) => ({ key, value })) },
  });
  return list;
}

function createVariableStore(initial, onChange) {
  const store = { ...(initial || {}) };
  return {
    _store: store,
    get: (key) => store[key],
    set: (key, value) => {
      store[key] = value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);
      if (onChange) onChange();
    },
    unset: (key) => {
      delete store[key];
      if (onChange) onChange();
    },
    has: (key) => Object.prototype.hasOwnProperty.call(store, key),
    clear: () => {
      for (const key of Object.keys(store)) delete store[key];
      if (onChange) onChange();
    },
    toObject: () => ({ ...store }),
    replaceIn: (text) =>
      String(text ?? "").replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, key) =>
        Object.prototype.hasOwnProperty.call(store, key) ? store[key] : match
      ),
  };
}

function scriptLogText(args) {
  return args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      if (arg instanceof Error) return arg.message;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(" ");
}

// Wraps a raw /api/send result in the shape pm.response and the
// pm.sendRequest callback expect.
function wrapScriptResponse(response) {
  const data = response || {};
  return {
    code: data.status,
    status: data.reason,
    reason: () => data.reason,
    responseTime: data.time_ms,
    responseSize: data.size,
    headers: createHeaderList(data.headers),
    text: () => data.body || "",
    json() {
      return JSON.parse(data.body || "null");
    },
    get to() {
      return createResponseAssertions(data);
    },
  };
}

// ctx:
//   environment / collectionVariables / globals / iterationData: plain maps
//   request: { method, url, headers: {k: v}, body }
//   response: raw /api/send result (post-response scripts only)
//   info: { requestName, requestId, eventName, iteration, iterationCount }
//   sendRequest: async (payload) => raw /api/send result
function createPm(ctx) {
  const tests = [];
  const pending = [];
  const flow = { nextRequest: undefined, skip: false };
  const environment = createVariableStore(ctx.environment);
  const collectionVariables = createVariableStore(ctx.collectionVariables);
  const globals = createVariableStore(ctx.globals);
  const iterationData = createVariableStore(ctx.iterationData);
  const request = ctx.request || {};
  const headerEdits = [];
  const reqHeaders = { ...(request.headers || {}) };

  const lookup = (key) => {
    for (const scope of [iterationData, environment, collectionVariables, globals]) {
      if (scope.has(key)) return scope.get(key);
    }
    return undefined;
  };

  const requestHeaderList = {
    get: (name) => {
      const hit = Object.keys(reqHeaders).find((k) => k.toLowerCase() === String(name).toLowerCase());
      return hit ? reqHeaders[hit] : undefined;
    },
    has: (name) => Object.keys(reqHeaders).some((k) => k.toLowerCase() === String(name).toLowerCase()),
    add: (header) => {
      const { key, value } = typeof header === "string" ? splitHeaderLine(header) : header || {};
      if (!key) return;
      reqHeaders[key] = String(value ?? "");
      headerEdits.push({ op: "add", key, value: String(value ?? "") });
    },
    upsert: (header) => {
      const { key, value } = typeof header === "string" ? splitHeaderLine(header) : header || {};
      if (!key) return;
      reqHeaders[key] = String(value ?? "");
      headerEdits.push({ op: "upsert", key, value: String(value ?? "") });
    },
    remove: (name) => {
      for (const k of Object.keys(reqHeaders)) {
        if (k.toLowerCase() === String(name).toLowerCase()) delete reqHeaders[k];
      }
      headerEdits.push({ op: "remove", key: String(name) });
    },
    toObject: () => ({ ...reqHeaders }),
  };

  const pm = {
    environment,
    collectionVariables,
    globals,
    iterationData,
    variables: {
      get: lookup,
      set: (key, value) => environment.set(key, value),
      unset: (key) => environment.unset(key),
      has: (key) => lookup(key) !== undefined,
      replaceIn: (text) => {
        const replaced = String(text ?? "").replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, key) => {
          const value = lookup(key);
          return value === undefined ? match : value;
        });
        // Dynamic variables ({{$guid}}, {{$timestamp}}, {{origin}}, ...)
        return ctx.resolveDynamic ? ctx.resolveDynamic(replaced) : replaced;
      },
      toObject: () => ({ ...globals._store, ...collectionVariables._store, ...environment._store, ...iterationData._store }),
    },
    info: { eventName: "prerequest", iteration: 0, iterationCount: 1, requestName: "", requestId: "", ...(ctx.info || {}) },
    request: {
      method: request.method,
      url: Object.assign(String(request.url || ""), { toString: () => String(request.url || "") }),
      headers: requestHeaderList,
      body: request.body == null ? undefined : { raw: request.body, toString: () => String(request.body) },
    },
    response: wrapScriptResponse(ctx.response),
    test(name, fn) {
      try {
        const result = fn();
        if (result && typeof result.then === "function") {
          pending.push(
            result.then(
              () => tests.push({ name, passed: true, error: null }),
              (err) => tests.push({ name, passed: false, error: (err && err.message) || String(err) })
            )
          );
          return;
        }
        tests.push({ name, passed: true, error: null });
      } catch (err) {
        tests.push({ name, passed: false, error: (err && err.message) || String(err) });
      }
    },
    expect: createExpect,
    sendRequest(input, callback) {
      const payload = normalizeSendRequest(input, pm.variables.replaceIn);
      const promise = (ctx.sendRequest ? ctx.sendRequest(payload) : Promise.reject(new Error("pm.sendRequest is not available here")))
        .then((raw) => {
          if (raw && raw.error && !raw.status) throw new Error(raw.error);
          const wrapped = wrapScriptResponse(raw);
          if (callback) callback(null, wrapped);
          return wrapped;
        })
        .catch((err) => {
          if (callback) callback(err, null);
          else throw err;
        });
      pending.push(promise.catch(() => {}));
      return promise;
    },
    setNextRequest: (name) => {
      flow.nextRequest = name;
    },
    execution: {
      setNextRequest: (name) => {
        flow.nextRequest = name;
      },
      skipRequest: () => {
        flow.skip = true;
      },
    },
    _tests: tests,
    _pending: pending,
    _flow: flow,
    _headerEdits: headerEdits,
  };
  pm.test.skip = (name) => tests.push({ name, passed: true, skipped: true, error: null });
  return pm;
}

function splitHeaderLine(line) {
  const index = String(line).indexOf(":");
  if (index < 0) return { key: String(line).trim(), value: "" };
  return { key: line.slice(0, index).trim(), value: line.slice(index + 1).trim() };
}

// pm.sendRequest accepts a URL string or a Postman request definition.
function normalizeSendRequest(input, resolve) {
  if (typeof input === "string") {
    return { method: "GET", url: resolve(input), headers: {}, body: null };
  }
  const def = input || {};
  const headers = {};
  const rawHeaders = def.header || def.headers || [];
  if (Array.isArray(rawHeaders)) {
    for (const row of rawHeaders) {
      if (typeof row === "string") {
        const { key, value } = splitHeaderLine(row);
        if (key) headers[key] = resolve(value);
      } else if (row && row.key && !row.disabled) {
        headers[row.key] = resolve(String(row.value ?? ""));
      }
    }
  } else if (rawHeaders && typeof rawHeaders === "object") {
    for (const [key, value] of Object.entries(rawHeaders)) headers[key] = resolve(String(value ?? ""));
  }
  let body = null;
  const b = def.body;
  if (b && typeof b === "object") {
    if (b.mode === "urlencoded") {
      const params = new URLSearchParams();
      for (const row of b.urlencoded || []) if (row && row.key && !row.disabled) params.append(row.key, resolve(String(row.value ?? "")));
      body = params.toString();
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else if (b.mode === "raw" || b.raw != null) {
      body = resolve(typeof b.raw === "string" ? b.raw : JSON.stringify(b.raw));
    }
  } else if (typeof b === "string") {
    body = resolve(b);
  }
  const url = typeof def.url === "string" ? def.url : def.url?.raw || "";
  return { method: String(def.method || "GET").toUpperCase(), url: resolve(url), headers, body };
}

// Runs a Postman-style script. Async because pm.sendRequest callbacks (and
// async pm.test bodies) settle after the script body returns; we wait for
// them — including requests started from inside callbacks — before
// reporting results.
async function runUserScript(code, ctx) {
  const pm = createPm(ctx);
  const logs = [];
  const log = (level) => (...args) => logs.push({ level, text: scriptLogText(args) });
  const sandboxConsole = { log: log("log"), info: log("info"), warn: log("warn"), error: log("error"), debug: log("log") };
  const result = () => ({
    tests: pm._tests,
    logs,
    env: pm.environment._store,
    collectionVars: pm.collectionVariables._store,
    globals: pm.globals._store,
    headerEdits: pm._headerEdits,
    nextRequest: pm._flow.nextRequest,
    skipRequest: pm._flow.skip,
  });
  if (!code || !String(code).trim()) return result();

  // Legacy (pre-pm) Postman sandbox globals still common in older collections.
  const legacyTests = {};
  const response = ctx.response || {};
  const postman = {
    setEnvironmentVariable: (k, v) => pm.environment.set(k, v),
    getEnvironmentVariable: (k) => pm.environment.get(k),
    clearEnvironmentVariable: (k) => pm.environment.unset(k),
    clearEnvironmentVariables: () => pm.environment.clear(),
    setGlobalVariable: (k, v) => pm.globals.set(k, v),
    getGlobalVariable: (k) => pm.globals.get(k),
    clearGlobalVariable: (k) => pm.globals.unset(k),
    getResponseHeader: (name) => pm.response.headers.get(name),
    setNextRequest: (name) => pm.setNextRequest(name),
  };
  const legacy = {
    postman,
    tests: legacyTests,
    environment: { ...pm.environment._store },
    globals: { ...pm.globals._store },
    data: { ...pm.iterationData._store },
    iteration: pm.info.iteration,
    responseBody: response.body || "",
    responseCode: { code: response.status, name: response.reason, detail: response.reason },
    responseHeaders: Object.fromEntries(response.headers || []),
    responseTime: response.time_ms,
    request: { url: ctx.request?.url, method: ctx.request?.method, headers: ctx.request?.headers || {}, data: ctx.request?.body },
  };
  try {
    // The user code goes in its own block so `const data = ...` etc. may
    // shadow the legacy globals instead of clashing with the parameters.
    const fn = new Function("pm", "console", ...Object.keys(legacy), `"use strict";\n{\n${code}\n}`);
    fn(pm, sandboxConsole, ...Object.values(legacy));
  } catch (err) {
    pm._tests.push({ name: "Script error", passed: false, error: (err && err.message) || String(err) });
  }
  // Drain pending async work; callbacks may queue more.
  for (let round = 0; round < 20 && pm._pending.length; round += 1) {
    const batch = pm._pending.splice(0);
    await Promise.allSettled(batch);
  }
  for (const [name, passed] of Object.entries(legacyTests)) {
    pm._tests.push({ name, passed: Boolean(passed), error: passed ? null : "assertion failed" });
  }
  return result();
}
