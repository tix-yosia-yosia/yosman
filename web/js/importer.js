// Import/export engine for the Import dialog. Each source (file, pasted text,
// fetched link) is analyzed into "candidates" the user can tick before they
// are applied to the workspace. Supported inputs:
//   Postman Collection v2.0 / v2.1 / v1, Postman environment, Postman globals,
//   Postman data dump, Yosman workspace / collection, OpenAPI 3 / Swagger 2
//   (JSON or YAML), Insomnia v4 export, cURL commands.

const HTTP_METHODS_LOWER = ["get", "post", "put", "patch", "delete", "head", "options"];

async function apiYamlToJson(text) {
  const res = await fetch("/api/yaml-to-json", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error("YAML conversion failed");
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "Not valid YAML");
  return data.data;
}

function countRequests(nodes) {
  let count = 0;
  walk(nodes, (node) => {
    if (node.type === "request") count += 1;
  });
  return count;
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

// Give every node in a tree fresh ids so an imported or copied collection
// never collides with what's already in the workspace.
function reassignIds(nodes) {
  for (const node of nodes || []) {
    node.id = uid(node.type === "folder" ? "fld" : "req");
    if (node.type === "folder") reassignIds(node.children);
  }
}

function cloneCollection(collection, name) {
  const copy = JSON.parse(JSON.stringify(collection));
  copy.id = uid("col");
  copy.name = name;
  reassignIds(copy.children);
  return copy;
}

// ---- Format detection -------------------------------------------------------

async function parseImportText(text, filename = "") {
  const trimmed = String(text || "").trim();
  if (!trimmed) throw new Error("Nothing to import");
  if (looksLikeCurl(trimmed)) return { kind: "curl", text: trimmed };
  try {
    return { kind: "json", data: JSON.parse(trimmed) };
  } catch (jsonErr) {
    const yamlish = /\.(ya?ml)$/i.test(filename) || /^(openapi|swagger)\s*:/m.test(trimmed);
    if (yamlish) return { kind: "json", data: await apiYamlToJson(trimmed) };
    throw new Error(`Not valid JSON${filename ? ` (${filename})` : ""}: ${jsonErr.message}`);
  }
}

function isPostmanV1Collection(data) {
  return Boolean(data && typeof data === "object" && data.name && Array.isArray(data.requests) && !data.item);
}

function isPostmanDump(data) {
  return Boolean(
    data &&
      Array.isArray(data.collections) &&
      (Array.isArray(data.environments) || data.version) &&
      !(data.collections[0] && Array.isArray(data.collections[0].children))
  );
}

function isYosmanWorkspace(data) {
  return Boolean(
    data &&
      Array.isArray(data.collections) &&
      (data.collections.length === 0 || Array.isArray(data.collections[0].children))
  );
}

function postmanSchemaLabel(data) {
  const schema = String((data.collection || data).info?.schema || "");
  if (schema.includes("v2.0")) return "Postman v2.0";
  if (schema.includes("v2.1")) return "Postman v2.1";
  return "Postman";
}

// Analyze one parsed source into importable candidates.
function analyzeImport(parsed, sourceName) {
  if (parsed.kind === "curl") {
    const req = parseCurl(parsed.text);
    return [{ type: "request", format: "cURL", name: `${req.method} ${req.name}`, summary: "1 request", request: req, source: sourceName }];
  }
  const data = parsed.data;
  if (!data || typeof data !== "object") throw new Error("Unsupported file");

  if (isPostmanCollection(data)) {
    const imported = importPostmanCollection(data);
    return [collectionCandidate(imported.collection, postmanSchemaLabel(data), sourceName)];
  }
  if (isPostmanV1Collection(data)) {
    return [collectionCandidate(importPostmanV1Collection(data), "Postman v1", sourceName)];
  }
  if (data._postman_variable_scope === "globals") {
    const vars = (data.values || []).filter((row) => row && row.key).map((row) => kv(row.key, String(row.value ?? ""), row.enabled !== false));
    return [{ type: "globals", format: "Postman globals", name: "Globals", summary: plural(vars.length, "variable"), variables: vars, source: sourceName }];
  }
  if (isPostmanEnvironment(data)) {
    const env = importPostmanEnvironment(data);
    return [environmentCandidate(env, "Postman", sourceName)];
  }
  if (isPostmanDump(data)) {
    const out = [];
    for (const col of data.collections || []) {
      try {
        if (isPostmanCollection(col)) out.push(collectionCandidate(importPostmanCollection(col).collection, postmanSchemaLabel(col), sourceName));
        else if (isPostmanV1Collection(col)) out.push(collectionCandidate(importPostmanV1Collection(col), "Postman v1", sourceName));
      } catch (err) {
        out.push({ type: "error", name: col?.name || "Collection", summary: err.message, source: sourceName });
      }
    }
    for (const env of data.environments || []) {
      out.push(environmentCandidate(importPostmanEnvironment(env), "Postman", sourceName));
    }
    if (Array.isArray(data.globals) && data.globals.length) {
      const vars = data.globals.filter((row) => row && row.key).map((row) => kv(row.key, String(row.value ?? ""), row.enabled !== false));
      out.push({ type: "globals", format: "Postman globals", name: "Globals", summary: plural(vars.length, "variable"), variables: vars, source: sourceName });
    }
    if (!out.length) throw new Error("The Postman data dump is empty");
    return out;
  }
  if (isYosmanWorkspace(data)) {
    const cols = data.collections || [];
    const envs = data.environments || [];
    return [
      {
        type: "workspace",
        format: "Yosman workspace",
        name: "Workspace",
        summary: `${plural(cols.length, "collection")}, ${plural(envs.length, "environment")}`,
        workspace: data,
        source: sourceName,
      },
    ];
  }
  if (Array.isArray(data.children) && data.name) {
    const col = JSON.parse(JSON.stringify(data));
    return [collectionCandidate(col, "Yosman", sourceName)];
  }
  if (data.openapi || data.swagger) {
    return [collectionCandidate(importOpenApi(data), data.openapi ? `OpenAPI ${data.openapi}` : `Swagger ${data.swagger}`, sourceName)];
  }
  if (data._type === "export" && Array.isArray(data.resources)) {
    const { collections, environments } = importInsomnia(data);
    return [
      ...collections.map((col) => collectionCandidate(col, "Insomnia v4", sourceName)),
      ...environments.map((env) => environmentCandidate(env, "Insomnia v4", sourceName)),
    ];
  }
  throw new Error("Unrecognized format. Supported: Postman (collection, environment, globals, dump), OpenAPI/Swagger, Insomnia, Yosman, cURL.");
}

function collectionCandidate(collection, format, source) {
  collection.id = uid("col");
  reassignIds(collection.children);
  collection.variables = collection.variables || [];
  const vars = collection.variables.filter((row) => row.key).length;
  const requests = countRequests(collection.children);
  return {
    type: "collection",
    format,
    name: collection.name || "Imported collection",
    summary: `${plural(requests, "request")}${vars ? ` · ${plural(vars, "variable")}` : ""}`,
    collection,
    source,
  };
}

function environmentCandidate(env, format, source) {
  env.id = uid("env");
  return {
    type: "environment",
    format,
    name: env.name || "Imported environment",
    summary: plural(env.variables.filter((row) => row.key).length, "variable"),
    environment: env,
    source,
  };
}

// Apply ticked candidates. opts: { varsAsEnv, activateEnv, workspaceMode, requestTarget }
function applyImportCandidates(candidates, opts) {
  const result = { collections: 0, environments: 0, requests: 0, firstRequestId: null, replaced: false };
  for (const item of candidates) {
    if (item.type === "workspace") {
      if (opts.workspaceMode === "replace") {
        const data = JSON.parse(JSON.stringify(item.workspace));
        data.environments = data.environments || [];
        data.history = data.history || [];
        state.workspace = data;
        state.openIds = [];
        state.activeId = null;
        result.replaced = true;
        continue;
      }
      for (const col of item.workspace.collections || []) {
        const copy = cloneCollection(col, uniqueImportedName(col.name, state.workspace.collections.map((c) => c.name)));
        state.workspace.collections.push(copy);
        result.collections += 1;
      }
      for (const env of item.workspace.environments || []) {
        const copy = JSON.parse(JSON.stringify(env));
        copy.id = uid("env");
        copy.name = uniqueImportedName(copy.name, state.workspace.environments.map((e) => e.name));
        state.workspace.environments.push(copy);
        result.environments += 1;
      }
      continue;
    }
    if (item.type === "collection") {
      const col = item.collection;
      col.name = uniqueImportedName(col.name, state.workspace.collections.map((c) => c.name));
      state.workspace.collections.push(col);
      result.collections += 1;
      if (!result.firstRequestId) {
        walk(col.children, (node) => {
          if (node.type === "request" && !result.firstRequestId) result.firstRequestId = node.id;
        });
      }
      const vars = (col.variables || []).filter((row) => row.key);
      if (opts.varsAsEnv && vars.length) {
        const env = {
          id: uid("env"),
          name: uniqueImportedName(`${col.name} vars`, state.workspace.environments.map((e) => e.name)),
          variables: vars.map((row) => ({ ...row })),
        };
        state.workspace.environments.push(env);
        result.environments += 1;
        if (opts.activateEnv) state.workspace.active_environment_id = env.id;
      }
      continue;
    }
    if (item.type === "environment") {
      const env = item.environment;
      env.name = uniqueImportedName(env.name, state.workspace.environments.map((e) => e.name));
      state.workspace.environments.push(env);
      result.environments += 1;
      if (opts.activateEnv) state.workspace.active_environment_id = env.id;
      continue;
    }
    if (item.type === "globals") {
      state.workspace.globals = state.workspace.globals || [];
      for (const row of item.variables) {
        const existing = state.workspace.globals.find((g) => g.key === row.key);
        if (existing) Object.assign(existing, row);
        else state.workspace.globals.push({ ...row });
      }
      continue;
    }
    if (item.type === "request") {
      const req = item.request;
      req.id = uid("req");
      placeRequest(req, opts.requestTarget);
      result.requests += 1;
      if (!result.firstRequestId) result.firstRequestId = req.id;
    }
  }
  return result;
}

function placeRequest(req, targetValue) {
  const [kind, id] = String(targetValue || "").split(":");
  if (kind === "folder") {
    const loc = locate(id);
    if (loc && loc.node.type === "folder") {
      loc.node.children = loc.node.children || [];
      loc.node.children.push(req);
      return;
    }
  }
  let collection = state.workspace.collections.find((col) => col.id === id) || state.workspace.collections[0];
  if (!collection) {
    collection = { id: uid("col"), name: "Imported requests", description: "", variables: [], children: [] };
    state.workspace.collections.push(collection);
  }
  collection.children.push(req);
}

// ---- Postman v1 -------------------------------------------------------------

function v1Headers(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const disabled = line.startsWith("//");
      const clean = disabled ? line.slice(2).trim() : line;
      const index = clean.indexOf(":");
      return kv(index >= 0 ? clean.slice(0, index).trim() : clean, index >= 0 ? clean.slice(index + 1).trim() : "", !disabled);
    });
}

function importPostmanV1Collection(data) {
  const requests = new Map((data.requests || []).map((r) => [r.id, r]));
  const folders = new Map((data.folders || []).map((f) => [f.id, f]));
  const used = new Set();

  const convertRequest = (r) => {
    used.add(r.id);
    const req = emptyRequest(r.name || r.url || "Untitled");
    const urlInfo = postmanUrl(r.url || "");
    req.method = String(r.method || "GET").toUpperCase();
    req.url = urlInfo.url;
    req.params = urlInfo.params.length ? urlInfo.params : [kv()];
    req.headers = Array.isArray(r.headerData) && r.headerData.length
      ? r.headerData.filter((h) => h && h.key).map((h) => kv(h.key, String(h.value ?? ""), h.enabled !== false))
      : v1Headers(r.headers);
    const mode = r.dataMode;
    if (mode === "raw" && r.rawModeData) {
      req.body = r.rawModeData;
      req.body_type = /^\s*[{[]/.test(r.rawModeData) ? "json" : "raw";
    } else if ((mode === "urlencoded" || mode === "params") && Array.isArray(r.data) && r.data.length) {
      req.body_type = mode === "urlencoded" ? "urlencoded" : "formdata";
      req.body = r.data.filter((row) => row && row.key && row.enabled !== false && row.type !== "file").map((row) => `${row.key}=${row.value ?? ""}`).join("\n");
    }
    req.pre_request_script = r.preRequestScript || "";
    req.test_script = r.tests || "";
    req.description = postmanText(r.description);
    return req;
  };

  const buildFolder = (folder) => {
    const children = [];
    for (const childId of folder.folders_order || []) {
      const child = folders.get(childId);
      if (child) children.push(buildFolder(child));
    }
    for (const reqId of folder.order || []) {
      const r = requests.get(reqId);
      if (r) children.push(convertRequest(r));
    }
    return { id: uid("fld"), type: "folder", name: folder.name || "Folder", children };
  };

  const nested = new Set();
  for (const f of folders.values()) for (const id of f.folders_order || []) nested.add(id);
  const rootFolderIds = data.folders_order || [...folders.keys()].filter((id) => !nested.has(id));
  const children = rootFolderIds.map((id) => folders.get(id)).filter(Boolean).map(buildFolder);
  for (const reqId of data.order || []) {
    const r = requests.get(reqId);
    if (r && !used.has(r.id)) children.push(convertRequest(r));
  }
  for (const r of requests.values()) if (!used.has(r.id)) children.push(convertRequest(r));
  return {
    id: uid("col"),
    name: data.name || "Imported collection",
    description: postmanText(data.description),
    variables: (data.variables || []).filter((v) => v && v.key).map((v) => kv(v.key, String(v.value ?? ""), v.enabled !== false)),
    children,
  };
}

// ---- OpenAPI 3 / Swagger 2 ----------------------------------------------------

function resolveRef(spec, node, seen = new Set()) {
  let current = node;
  while (current && typeof current === "object" && typeof current.$ref === "string") {
    if (seen.has(current.$ref)) return {};
    seen.add(current.$ref);
    if (!current.$ref.startsWith("#/")) return {};
    let target = spec;
    for (const part of current.$ref.slice(2).split("/")) {
      target = target?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
    }
    current = target || {};
  }
  return current || {};
}

function schemaExample(spec, schema, depth = 0, seen = new Set()) {
  if (!schema || depth > 8) return null;
  if (schema.$ref) {
    if (seen.has(schema.$ref)) return {};
    const next = new Set(seen);
    next.add(schema.$ref);
    return schemaExample(spec, resolveRef(spec, schema), depth + 1, next);
  }
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.reduce((acc, part) => {
      const value = schemaExample(spec, part, depth + 1, seen);
      return value && typeof value === "object" && !Array.isArray(value) ? { ...acc, ...value } : acc;
    }, {});
  }
  for (const key of ["oneOf", "anyOf"]) {
    if (Array.isArray(schema[key]) && schema[key].length) return schemaExample(spec, schema[key][0], depth + 1, seen);
  }
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  if (type === "object" || schema.properties) {
    const out = {};
    for (const [name, prop] of Object.entries(schema.properties || {})) {
      out[name] = schemaExample(spec, prop, depth + 1, seen);
    }
    return out;
  }
  if (type === "array") return [schemaExample(spec, schema.items, depth + 1, seen)];
  if (type === "integer" || type === "number") return 0;
  if (type === "boolean") return true;
  if (type === "string") {
    const formats = { "date-time": new Date(0).toISOString(), date: "1970-01-01", uuid: "00000000-0000-0000-0000-000000000000", email: "user@example.com", uri: "https://example.com" };
    return formats[schema.format] || "string";
  }
  return null;
}

function openApiBaseUrl(spec) {
  if (spec.openapi) {
    const server = (spec.servers || [])[0];
    if (!server) return "http://localhost";
    let url = server.url || "/";
    for (const [name, variable] of Object.entries(server.variables || {})) {
      url = url.replace(new RegExp(`\\{${name}\\}`, "g"), variable.default ?? "");
    }
    return url.replace(/\/$/, "");
  }
  const scheme = (spec.schemes || ["https"])[0];
  return `${scheme}://${spec.host || "localhost"}${(spec.basePath || "").replace(/\/$/, "")}`;
}

function openApiAuth(spec, op) {
  const requirements = op.security || spec.security || [];
  const schemes = spec.openapi ? spec.components?.securitySchemes || {} : spec.securityDefinitions || {};
  for (const requirement of requirements) {
    for (const name of Object.keys(requirement || {})) {
      const scheme = resolveRef(spec, schemes[name]);
      if (!scheme) continue;
      const type = String(scheme.type || "").toLowerCase();
      if ((type === "http" && String(scheme.scheme).toLowerCase() === "bearer") || type === "oauth2" || type === "openidconnect") {
        return { auth_type: "bearer", auth: { ...emptyAuth(), token: "{{bearerToken}}" } };
      }
      if ((type === "http" && String(scheme.scheme).toLowerCase() === "basic") || type === "basic") {
        return { auth_type: "basic", auth: { ...emptyAuth(), username: "{{username}}", password: "{{password}}" } };
      }
      if (type === "apikey") {
        return { auth_type: "apikey", auth: { ...emptyAuth(), api_key: scheme.name || "X-API-Key", api_value: "{{apiKey}}", api_in: scheme.in === "query" ? "query" : "header" } };
      }
    }
  }
  return null;
}

function openApiParamValue(spec, param) {
  const schema = param.schema || param;
  const value = param.example ?? schemaExample(spec, schema);
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function importOpenApi(spec) {
  const baseUrl = openApiBaseUrl(spec);
  const folders = new Map();
  const root = [];
  for (const [path, rawItem] of Object.entries(spec.paths || {})) {
    const item = resolveRef(spec, rawItem);
    for (const method of HTTP_METHODS_LOWER) {
      const op = item[method];
      if (!op) continue;
      const params = [...(item.parameters || []), ...(op.parameters || [])].map((p) => resolveRef(spec, p));
      const req = emptyRequest(op.summary || op.operationId || `${method.toUpperCase()} ${path}`);
      req.method = method.toUpperCase();
      let urlPath = path;
      for (const p of params.filter((p) => p.in === "path")) {
        const value = openApiParamValue(spec, p);
        urlPath = urlPath.replace(`{${p.name}}`, value && value !== "string" && value !== "0" ? value : `{{${p.name}}}`);
      }
      urlPath = urlPath.replace(/\{([^}]+)\}/g, "{{$1}}");
      req.url = `{{baseUrl}}${urlPath}`;
      const query = params.filter((p) => p.in === "query").map((p) => kv(p.name, openApiParamValue(spec, p), Boolean(p.required)));
      req.params = query.length ? query : [kv()];
      const headerParams = params.filter((p) => p.in === "header").map((p) => kv(p.name, openApiParamValue(spec, p), Boolean(p.required)));
      req.headers = [kv("Accept", "application/json"), ...headerParams];
      req.description = [op.description, op.operationId ? `operationId: ${op.operationId}` : ""].filter(Boolean).join("\n\n");

      // Request body
      if (spec.openapi && op.requestBody) {
        const body = resolveRef(spec, op.requestBody);
        const content = body.content || {};
        const jsonType = Object.keys(content).find((t) => /json/i.test(t));
        if (jsonType) {
          const media = content[jsonType];
          const example = media.example ?? Object.values(media.examples || {}).map((e) => resolveRef(spec, e).value)[0] ?? schemaExample(spec, media.schema);
          req.body_type = "json";
          req.body = JSON.stringify(example ?? {}, null, 2);
        } else if (content["application/x-www-form-urlencoded"] || content["multipart/form-data"]) {
          const isForm = Boolean(content["multipart/form-data"]);
          const media = content["multipart/form-data"] || content["application/x-www-form-urlencoded"];
          const sample = schemaExample(spec, media.schema) || {};
          req.body_type = isForm ? "formdata" : "urlencoded";
          req.body = Object.entries(sample).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v ?? ""}`).join("\n");
        } else if (Object.keys(content).length) {
          req.body_type = "raw";
          req.body = "";
        }
      } else if (!spec.openapi) {
        const bodyParam = params.find((p) => p.in === "body");
        const formParams = params.filter((p) => p.in === "formData");
        if (bodyParam) {
          req.body_type = "json";
          req.body = JSON.stringify(schemaExample(spec, bodyParam.schema) ?? {}, null, 2);
        } else if (formParams.length) {
          const consumes = op.consumes || spec.consumes || [];
          req.body_type = consumes.includes("multipart/form-data") ? "formdata" : "urlencoded";
          req.body = formParams.map((p) => `${p.name}=${openApiParamValue(spec, p)}`).join("\n");
        }
      }
      if (req.body_type === "json") req.headers.push(kv("Content-Type", "application/json"));

      const auth = openApiAuth(spec, op);
      if (auth) Object.assign(req, auth);

      // First documented 2xx response becomes the mock.
      const responses = op.responses || {};
      const okCode = Object.keys(responses).find((code) => /^2/.test(code));
      if (okCode) {
        const response = resolveRef(spec, responses[okCode]);
        let example = null;
        if (spec.openapi) {
          const content = response.content || {};
          const jsonType = Object.keys(content).find((t) => /json/i.test(t));
          if (jsonType) {
            const media = content[jsonType];
            example = media.example ?? Object.values(media.examples || {}).map((e) => resolveRef(spec, e).value)[0] ?? schemaExample(spec, media.schema);
          }
        } else {
          example = response.examples?.["application/json"] ?? schemaExample(spec, response.schema);
        }
        req.mock_status = Number(okCode) || 200;
        if (example !== null && example !== undefined) req.mock_body = JSON.stringify(example, null, 2);
      }

      const tag = (op.tags || [])[0];
      if (tag) {
        if (!folders.has(tag)) {
          const folder = { id: uid("fld"), type: "folder", name: tag, children: [] };
          folders.set(tag, folder);
          root.push(folder);
        }
        folders.get(tag).children.push(req);
      } else {
        root.push(req);
      }
    }
  }
  return {
    id: uid("col"),
    name: spec.info?.title || "OpenAPI import",
    description: spec.info?.description || "",
    variables: [kv("baseUrl", baseUrl)],
    children: root,
  };
}

// ---- Insomnia v4 --------------------------------------------------------------

function insomniaText(text) {
  // {{ _.baseUrl }} → {{baseUrl}}
  return String(text ?? "").replace(/\{\{\s*_\.([\w.-]+)\s*\}\}/g, "{{$1}}");
}

function flattenInsomniaData(data, prefix = "", out = {}) {
  for (const [key, value] of Object.entries(data || {})) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) flattenInsomniaData(value, name, out);
    else out[name] = typeof value === "object" ? JSON.stringify(value) : String(value ?? "");
  }
  return out;
}

function importInsomnia(data) {
  const resources = data.resources || [];
  const byParent = new Map();
  for (const res of resources) {
    if (!byParent.has(res.parentId)) byParent.set(res.parentId, []);
    byParent.get(res.parentId).push(res);
  }
  for (const list of byParent.values()) list.sort((a, b) => (a.metaSortKey ?? 0) - (b.metaSortKey ?? 0));

  const convertRequest = (r) => {
    const req = emptyRequest(r.name || "Untitled");
    req.method = String(r.method || "GET").toUpperCase();
    const urlInfo = postmanUrl(insomniaText(r.url || ""));
    req.url = urlInfo.url;
    const params = [...urlInfo.params, ...(r.parameters || []).filter((p) => p && p.name).map((p) => kv(p.name, insomniaText(p.value), !p.disabled))];
    req.params = params.length ? params : [kv()];
    req.headers = (r.headers || []).filter((h) => h && h.name).map((h) => kv(h.name, insomniaText(h.value), !h.disabled));
    const body = r.body || {};
    const mime = String(body.mimeType || "");
    if (body.text != null && body.text !== "") {
      req.body = insomniaText(body.text);
      req.body_type = /json/i.test(mime) ? "json" : "raw";
    } else if (Array.isArray(body.params) && body.params.length) {
      req.body_type = /multipart/i.test(mime) ? "formdata" : "urlencoded";
      req.body = body.params.filter((p) => p && p.name && !p.disabled && p.type !== "file").map((p) => `${p.name}=${insomniaText(p.value)}`).join("\n");
    }
    const auth = r.authentication || {};
    if (auth.type === "bearer") {
      req.auth_type = "bearer";
      req.auth = { ...emptyAuth(), token: insomniaText(auth.token) };
    } else if (auth.type === "basic") {
      req.auth_type = "basic";
      req.auth = { ...emptyAuth(), username: insomniaText(auth.username), password: insomniaText(auth.password) };
    } else if (auth.type === "apikey") {
      req.auth_type = "apikey";
      req.auth = { ...emptyAuth(), api_key: auth.key || "", api_value: insomniaText(auth.value), api_in: auth.addTo === "queryParams" ? "query" : "header" };
    }
    req.description = r.description || "";
    return req;
  };

  const buildChildren = (parentId) =>
    (byParent.get(parentId) || [])
      .map((res) => {
        if (res._type === "request_group") return { id: uid("fld"), type: "folder", name: res.name || "Folder", children: buildChildren(res._id) };
        if (res._type === "request") return convertRequest(res);
        return null;
      })
      .filter(Boolean);

  const collections = [];
  const environments = [];
  for (const ws of resources.filter((res) => res._type === "workspace")) {
    collections.push({ id: uid("col"), name: ws.name || "Insomnia import", description: ws.description || "", variables: [], children: buildChildren(ws._id) });
    const baseEnvs = (byParent.get(ws._id) || []).filter((res) => res._type === "environment");
    for (const base of baseEnvs) {
      const baseVars = flattenInsomniaData(base.data);
      const subs = (byParent.get(base._id) || []).filter((res) => res._type === "environment");
      const targets = subs.length ? subs : [base];
      for (const env of targets) {
        const vars = env === base ? baseVars : { ...baseVars, ...flattenInsomniaData(env.data) };
        environments.push({
          id: uid("env"),
          name: env === base ? `${ws.name || "Insomnia"} base` : env.name || "Environment",
          variables: Object.entries(vars).map(([k, v]) => kv(k, insomniaText(v))),
        });
      }
    }
  }
  if (!collections.length) {
    // Exports without a workspace resource: group everything under one collection.
    const roots = resources.filter((res) => (res._type === "request" || res._type === "request_group") && !resources.some((p) => p._id === res.parentId));
    const children = roots.map((res) => (res._type === "request_group" ? { id: uid("fld"), type: "folder", name: res.name, children: buildChildren(res._id) } : convertRequest(res)));
    collections.push({ id: uid("col"), name: "Insomnia import", description: "", variables: [], children });
  }
  return { collections, environments };
}

// ---- Export: Postman v2.1 -------------------------------------------------------

function splitPostmanUrl(raw) {
  const noQuery = raw.split("?")[0];
  const match = noQuery.match(/^([a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/i);
  if (match) {
    return { protocol: match[1], host: match[2].split("."), path: (match[3] || "").split("/").filter(Boolean) };
  }
  const parts = noQuery.split("/");
  const host = parts.shift();
  return { host: host ? [host] : [], path: parts.filter(Boolean) };
}

function postmanScriptEvent(listen, code) {
  return code && code.trim()
    ? [{ listen, script: { type: "text/javascript", exec: code.split("\n") } }]
    : [];
}

function exportPostmanAuth(req) {
  const a = req.auth || {};
  if (req.auth_type === "bearer") return { type: "bearer", bearer: [{ key: "token", value: a.token || "", type: "string" }] };
  if (req.auth_type === "basic") {
    return { type: "basic", basic: [{ key: "username", value: a.username || "", type: "string" }, { key: "password", value: a.password || "", type: "string" }] };
  }
  if (req.auth_type === "apikey") {
    return {
      type: "apikey",
      apikey: [
        { key: "key", value: a.api_key || "", type: "string" },
        { key: "value", value: a.api_value || "", type: "string" },
        { key: "in", value: a.api_in === "query" ? "query" : "header", type: "string" },
      ],
    };
  }
  return { type: "noauth" };
}

function exportPostmanBody(req) {
  if (req.body_type === "none" || !req.body) return undefined;
  if (req.body_type === "json") return { mode: "raw", raw: req.body, options: { raw: { language: "json" } } };
  if (req.body_type === "raw") return { mode: "raw", raw: req.body };
  const pairs = String(req.body)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf("=");
      return { key: i >= 0 ? line.slice(0, i) : line, value: i >= 0 ? line.slice(i + 1) : "", type: "text" };
    });
  if (req.body_type === "urlencoded") return { mode: "urlencoded", urlencoded: pairs };
  if (req.body_type === "formdata") return { mode: "formdata", formdata: pairs };
  return { mode: "raw", raw: req.body };
}

function exportPostmanItem(node, skipped) {
  if (node.type === "folder") {
    return { name: node.name, item: (node.children || []).map((child) => exportPostmanItem(child, skipped)).filter(Boolean) };
  }
  if (node.protocol === "grpc") {
    skipped.push(node.name);
    return null;
  }
  const query = (node.params || []).filter((row) => row.key).map((row) => ({ key: row.key, value: row.value || "", ...(row.enabled ? {} : { disabled: true }) }));
  const enabledQuery = query.filter((row) => !row.disabled).map((row) => `${row.key}=${row.value}`).join("&");
  const raw = enabledQuery ? `${node.url}${node.url.includes("?") ? "&" : "?"}${enabledQuery}` : node.url;
  const item = {
    name: node.name,
    event: [...postmanScriptEvent("prerequest", node.pre_request_script), ...postmanScriptEvent("test", node.test_script)],
    request: {
      method: node.method,
      header: (node.headers || []).filter((row) => row.key).map((row) => ({ key: row.key, value: row.value || "", type: "text", ...(row.enabled ? {} : { disabled: true }) })),
      url: { raw, ...splitPostmanUrl(node.url || ""), ...(query.length ? { query } : {}) },
      ...(node.description ? { description: node.description } : {}),
    },
    response: [],
  };
  if (node.auth_type && node.auth_type !== "none") item.request.auth = exportPostmanAuth(node);
  const body = exportPostmanBody(node);
  if (body) item.request.body = body;
  if (node.mock_enabled || node.mock_body) {
    item.response.push({
      name: "Example",
      originalRequest: { method: node.method, header: [], url: { raw } },
      status: "OK",
      code: Number(node.mock_status) || 200,
      _postman_previewlanguage: "json",
      header: (node.mock_headers || []).filter((row) => row.key && row.enabled !== false).map((row) => ({ key: row.key, value: row.value || "" })),
      body: node.mock_body || "",
    });
  }
  if (!item.event.length) delete item.event;
  return item;
}

function exportPostmanCollection(collection) {
  const skipped = [];
  const data = {
    info: {
      _postman_id: crypto.randomUUID(),
      name: collection.name,
      description: collection.description || "",
      schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    item: (collection.children || []).map((node) => exportPostmanItem(node, skipped)).filter(Boolean),
    variable: (collection.variables || []).filter((row) => row.key).map((row) => ({ key: row.key, value: row.value || "", ...(row.enabled === false ? { disabled: true } : {}) })),
  };
  if (collection.pre_request_script || collection.test_script) {
    data.event = [...postmanScriptEvent("prerequest", collection.pre_request_script), ...postmanScriptEvent("test", collection.test_script)];
  }
  return { data, skipped };
}

function exportPostmanEnvironment(env) {
  return {
    id: crypto.randomUUID(),
    name: env.name,
    values: (env.variables || []).filter((row) => row.key).map((row) => ({ key: row.key, value: row.value || "", type: "default", enabled: row.enabled !== false })),
    _postman_variable_scope: "environment",
    _postman_exported_at: new Date().toISOString(),
    _postman_exported_using: "Yosman",
  };
}

function safeFileName(name) {
  return String(name || "export").replace(/[\\/:*?"<>|]+/g, "_").trim() || "export";
}
