// Code snippet generators for the "Code" dialog. Each generator receives a
// resolved request (see resolveForCodegen) so URL, headers and body are built
// exactly the way Send builds them.

const CODEGEN_LANGUAGES = [
  { id: "curl", label: "cURL", mode: "shell" },
  { id: "go", label: "Go — net/http", mode: "go" },
  { id: "java-http", label: "Java — HttpClient", mode: "java" },
  { id: "java-okhttp", label: "Java — OkHttp", mode: "java" },
  { id: "python", label: "Python — requests", mode: "python" },
  { id: "python-http", label: "Python — http.client", mode: "python" },
  { id: "js-fetch", label: "JavaScript — fetch", mode: "js" },
];

const RAW_VARS = Symbol("rawVars");

function resolveForCodegen(req, vars) {
  const method = String(req.method || "GET").toUpperCase();
  const canHaveBody = method !== "GET" && method !== "HEAD";
  const url = buildUrl(req, vars);
  const headerMap = buildHeaders(req, vars);
  let body = null;
  if (canHaveBody && req.body_type === "formdata") {
    body = { mode: "formdata", fields: curlBodyLines(req.body, vars) };
    for (const key of Object.keys(headerMap)) if (key.toLowerCase() === "content-type") delete headerMap[key];
  } else if (canHaveBody && req.body_type === "urlencoded") {
    body = { mode: "urlencoded", fields: curlBodyLines(req.body, vars) };
  } else if (canHaveBody && req.body_type !== "none") {
    const text = interpolate(req.body || "", vars);
    if (text) body = { mode: "raw", text, json: req.body_type === "json" };
  }
  return { method, url, headers: Object.entries(headerMap), body };
}

function q(text) {
  return JSON.stringify(String(text ?? ""));
}

function indentLines(text, prefix) {
  return String(text)
    .split("\n")
    .map((line) => (line ? prefix + line : line))
    .join("\n");
}

function tryParseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

// ---- Go -------------------------------------------------------------------

function goString(text) {
  const value = String(text ?? "");
  if (!value.includes("`") && value.includes("\n")) return "`" + value + "`";
  return q(value);
}

function codegenGo(r) {
  const imports = new Set(["fmt", "io", "net/http"]);
  const lines = [];
  lines.push(`\tendpoint := ${q(r.url)}`);
  let bodyVar = "nil";
  if (r.body?.mode === "raw") {
    imports.add("strings");
    lines.push(`\tpayload := strings.NewReader(${goString(r.body.text)})`);
    bodyVar = "payload";
  } else if (r.body?.mode === "urlencoded") {
    imports.add("strings");
    imports.add("net/url");
    lines.push("\tform := url.Values{}");
    for (const { key, value } of r.body.fields) lines.push(`\tform.Add(${q(key)}, ${q(value)})`);
    lines.push("\tpayload := strings.NewReader(form.Encode())");
    bodyVar = "payload";
  } else if (r.body?.mode === "formdata") {
    imports.add("bytes");
    imports.add("mime/multipart");
    lines.push("\tpayload := &bytes.Buffer{}");
    lines.push("\twriter := multipart.NewWriter(payload)");
    for (const { key, value } of r.body.fields) lines.push(`\t_ = writer.WriteField(${q(key)}, ${q(value)})`);
    lines.push("\tif err := writer.Close(); err != nil {\n\t\tpanic(err)\n\t}");
    bodyVar = "payload";
  }
  lines.push("");
  lines.push(`\treq, err := http.NewRequest(${q(r.method)}, endpoint, ${bodyVar})`);
  lines.push("\tif err != nil {\n\t\tpanic(err)\n\t}");
  for (const [key, value] of r.headers) lines.push(`\treq.Header.Add(${q(key)}, ${q(value)})`);
  if (r.body?.mode === "formdata") lines.push('\treq.Header.Set("Content-Type", writer.FormDataContentType())');
  lines.push("");
  lines.push("\tres, err := http.DefaultClient.Do(req)");
  lines.push("\tif err != nil {\n\t\tpanic(err)\n\t}");
  lines.push("\tdefer res.Body.Close()");
  lines.push("");
  lines.push("\tbody, err := io.ReadAll(res.Body)");
  lines.push("\tif err != nil {\n\t\tpanic(err)\n\t}");
  lines.push("\tfmt.Println(res.Status)");
  lines.push("\tfmt.Println(string(body))");
  const importBlock = [...imports].sort().map((name) => `\t${q(name)}`).join("\n");
  return `package main\n\nimport (\n${importBlock}\n)\n\nfunc main() {\n${lines.join("\n")}\n}\n`;
}

// ---- Java (java.net.http) ---------------------------------------------------

// Headers HttpClient refuses to set (it manages them itself).
const JAVA_RESTRICTED_HEADERS = new Set(["connection", "content-length", "expect", "host", "upgrade"]);

function codegenJavaHttp(r) {
  const imports = ["java.net.URI", "java.net.http.HttpClient", "java.net.http.HttpRequest", "java.net.http.HttpResponse"];
  const pre = [];
  let publisher = "HttpRequest.BodyPublishers.noBody()";
  const extraHeaders = [];
  if (r.body?.mode === "raw") {
    publisher = `HttpRequest.BodyPublishers.ofString(${q(r.body.text)})`;
  } else if (r.body?.mode === "urlencoded") {
    imports.push("java.net.URLEncoder", "java.nio.charset.StandardCharsets");
    const parts = r.body.fields.map(
      ({ key, value }) =>
        `URLEncoder.encode(${q(key)}, StandardCharsets.UTF_8) + "=" + URLEncoder.encode(${q(value)}, StandardCharsets.UTF_8)`
    );
    pre.push(`        String form = String.join("&",\n            ${parts.join(",\n            ") || '""'});`);
    publisher = "HttpRequest.BodyPublishers.ofString(form)";
  } else if (r.body?.mode === "formdata") {
    pre.push('        String boundary = "----YosmanBoundary" + System.currentTimeMillis();');
    pre.push("        StringBuilder multipart = new StringBuilder();");
    for (const { key, value } of r.body.fields) {
      pre.push(`        multipart.append("--").append(boundary).append("\\r\\n")`);
      pre.push(`            .append("Content-Disposition: form-data; name=\\"").append(${q(key)}).append("\\"\\r\\n\\r\\n")`);
      pre.push(`            .append(${q(value)}).append("\\r\\n");`);
    }
    pre.push('        multipart.append("--").append(boundary).append("--\\r\\n");');
    publisher = "HttpRequest.BodyPublishers.ofString(multipart.toString())";
    extraHeaders.push('            .header("Content-Type", "multipart/form-data; boundary=" + boundary)');
  }
  const headerLines = r.headers
    .filter(([key]) => !JAVA_RESTRICTED_HEADERS.has(key.toLowerCase()))
    .map(([key, value]) => `            .header(${q(key)}, ${q(value)})`);
  const builder = [
    "        HttpRequest request = HttpRequest.newBuilder()",
    `            .uri(URI.create(${q(r.url)}))`,
    ...headerLines,
    ...extraHeaders,
    `            .method(${q(r.method)}, ${publisher})`,
    "            .build();",
  ];
  return `${imports.map((name) => `import ${name};`).join("\n")}

public class Main {
    public static void main(String[] args) throws Exception {
        HttpClient client = HttpClient.newBuilder()
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build();
${pre.length ? pre.join("\n") + "\n" : ""}${builder.join("\n")}

        HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
        System.out.println(response.statusCode());
        System.out.println(response.body());
    }
}
`;
}

// ---- Java (OkHttp) ----------------------------------------------------------

function codegenJavaOkHttp(r) {
  const lines = [];
  const contentType = r.headers.find(([key]) => key.toLowerCase() === "content-type")?.[1] || "text/plain";
  let bodyExpr = "null";
  if (r.body?.mode === "raw") {
    lines.push(`        MediaType mediaType = MediaType.parse(${q(contentType)});`);
    lines.push(`        RequestBody body = RequestBody.create(${q(r.body.text)}, mediaType);`);
    bodyExpr = "body";
  } else if (r.body?.mode === "urlencoded") {
    lines.push("        RequestBody body = new FormBody.Builder()");
    for (const { key, value } of r.body.fields) lines.push(`            .add(${q(key)}, ${q(value)})`);
    lines.push("            .build();");
    bodyExpr = "body";
  } else if (r.body?.mode === "formdata") {
    lines.push("        RequestBody body = new MultipartBody.Builder().setType(MultipartBody.FORM)");
    for (const { key, value } of r.body.fields) lines.push(`            .addFormDataPart(${q(key)}, ${q(value)})`);
    lines.push("            .build();");
    bodyExpr = "body";
  } else if (!["GET", "HEAD"].includes(r.method)) {
    // OkHttp requires a body for these methods.
    if (["POST", "PUT", "PATCH"].includes(r.method)) {
      lines.push('        RequestBody body = RequestBody.create("", null);');
      bodyExpr = "body";
    }
  }
  const builder = ["        Request request = new Request.Builder()", `            .url(${q(r.url)})`, `            .method(${q(r.method)}, ${bodyExpr})`];
  for (const [key, value] of r.headers) {
    if (r.body?.mode === "formdata" && key.toLowerCase() === "content-type") continue;
    builder.push(`            .addHeader(${q(key)}, ${q(value)})`);
  }
  builder.push("            .build();");
  return `import okhttp3.*;

public class Main {
    public static void main(String[] args) throws Exception {
        OkHttpClient client = new OkHttpClient();
${lines.length ? lines.join("\n") + "\n" : ""}${builder.join("\n")}

        try (Response response = client.newCall(request).execute()) {
            System.out.println(response.code());
            System.out.println(response.body().string());
        }
    }
}
`;
}

// ---- Python -----------------------------------------------------------------

function pyLiteral(value, indent = "") {
  const next = `${indent}    `;
  if (value === null) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return q(value);
  if (Array.isArray(value)) {
    if (!value.length) return "[]";
    return `[\n${value.map((item) => `${next}${pyLiteral(item, next)}`).join(",\n")}\n${indent}]`;
  }
  const entries = Object.entries(value);
  if (!entries.length) return "{}";
  return `{\n${entries.map(([k, v]) => `${next}${q(k)}: ${pyLiteral(v, next)}`).join(",\n")}\n${indent}}`;
}

function pyDict(pairs) {
  if (!pairs.length) return "{}";
  return `{\n${pairs.map(([k, v]) => `    ${q(k)}: ${q(v)}`).join(",\n")}\n}`;
}

function codegenPython(r) {
  const lines = [];
  const imports = ["import requests"];
  lines.push(`url = ${q(r.url)}`);
  const args = ["url"];
  let headers = r.headers;
  if (r.body?.mode === "raw") {
    const parsed = r.body.json ? tryParseJson(r.body.text) : { ok: false };
    if (parsed.ok) {
      imports.unshift("import json");
      lines.push(`payload = json.dumps(${pyLiteral(parsed.value)})`);
    } else {
      lines.push(`payload = ${q(r.body.text)}`);
    }
    args.push("data=payload");
  } else if (r.body?.mode === "urlencoded") {
    lines.push(`payload = ${pyDict(r.body.fields.map(({ key, value }) => [key, value]))}`);
    args.push("data=payload");
    headers = headers.filter(([key]) => key.toLowerCase() !== "content-type");
  } else if (r.body?.mode === "formdata") {
    const files = r.body.fields.map(({ key, value }) => `    ${q(key)}: (None, ${q(value)})`);
    lines.push(files.length ? `files = {\n${files.join(",\n")}\n}` : "files = {}");
    args.push("files=files");
  }
  lines.push(`headers = ${pyDict(headers)}`);
  args.push("headers=headers");
  return `${imports.join("\n")}

${lines.join("\n")}

response = requests.request(${q(r.method)}, ${args.join(", ")})

print(response.status_code)
print(response.text)
`;
}

function codegenPythonHttp(r) {
  let parsed;
  try {
    parsed = new URL(r.url);
  } catch {
    parsed = null;
  }
  const https = !parsed || parsed.protocol === "https:";
  const host = parsed ? parsed.host : "example.com";
  const path = parsed ? `${parsed.pathname}${parsed.search}` : r.url;
  const imports = ["import http.client"];
  const lines = [];
  lines.push(`conn = http.client.${https ? "HTTPSConnection" : "HTTPConnection"}(${q(host)})`);
  let headers = r.headers;
  let payload = '""';
  if (r.body?.mode === "raw") {
    lines.push(`payload = ${q(r.body.text)}`);
    payload = "payload";
  } else if (r.body?.mode === "urlencoded") {
    imports.push("from urllib.parse import urlencode");
    lines.push(`payload = urlencode(${pyDict(r.body.fields.map(({ key, value }) => [key, value]))})`);
    payload = "payload";
  } else if (r.body?.mode === "formdata") {
    lines.push('boundary = "----YosmanBoundary"');
    lines.push("parts = []");
    for (const { key, value } of r.body.fields) {
      lines.push(`parts.append("--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"" + ${q(key)} + "\\"\\r\\n\\r\\n" + ${q(value)} + "\\r\\n")`);
    }
    lines.push('payload = "".join(parts) + "--" + boundary + "--\\r\\n"');
    payload = "payload";
    headers = [...headers, ["Content-Type", "__BOUNDARY__"]];
  }
  const headerText = headers.length
    ? `{\n${headers
        .map(([k, v]) => (v === "__BOUNDARY__" ? `    ${q(k)}: "multipart/form-data; boundary=" + boundary` : `    ${q(k)}: ${q(v)}`))
        .join(",\n")}\n}`
    : "{}";
  lines.push(`headers = ${headerText}`);
  return `${imports.join("\n")}

${lines.join("\n")}
conn.request(${q(r.method)}, ${q(path || "/")}, ${payload}, headers)
res = conn.getresponse()
data = res.read()

print(res.status, res.reason)
print(data.decode("utf-8"))
`;
}

// ---- JavaScript -------------------------------------------------------------

function codegenFetch(r) {
  const lines = [];
  let headers = r.headers;
  let bodyExpr = null;
  if (r.body?.mode === "raw") {
    const parsed = r.body.json ? tryParseJson(r.body.text) : { ok: false };
    bodyExpr = parsed.ok ? `JSON.stringify(${JSON.stringify(parsed.value, null, 2)})` : q(r.body.text);
  } else if (r.body?.mode === "urlencoded") {
    lines.push("const body = new URLSearchParams();");
    for (const { key, value } of r.body.fields) lines.push(`body.append(${q(key)}, ${q(value)});`);
    bodyExpr = "body";
  } else if (r.body?.mode === "formdata") {
    lines.push("const body = new FormData();");
    for (const { key, value } of r.body.fields) lines.push(`body.append(${q(key)}, ${q(value)});`);
    bodyExpr = "body";
    headers = headers.filter(([key]) => key.toLowerCase() !== "content-type");
  }
  const opts = [`  method: ${q(r.method)}`];
  if (headers.length) {
    opts.push(`  headers: {\n${headers.map(([k, v]) => `    ${q(k)}: ${q(v)}`).join(",\n")}\n  }`);
  }
  if (bodyExpr) opts.push(`  body: ${indentLines(bodyExpr, "  ").trimStart()}`);
  opts.push('  redirect: "follow"');
  return `${lines.length ? lines.join("\n") + "\n\n" : ""}const response = await fetch(${q(r.url)}, {
${opts.join(",\n")}
});

console.log(response.status);
console.log(await response.text());
`;
}

// ---- gRPC (grpcurl) ---------------------------------------------------------

function shellQuote(text) {
  return `'${String(text ?? "").replace(/'/g, `'\\''`)}'`;
}

function grpcurlCommand(req, vars) {
  const g = req.grpc || {};
  const lines = ["grpcurl"];
  if (!g.tls) lines.push("-plaintext");
  for (const row of g.metadata || []) {
    if (row.enabled && row.key) lines.push(`-H ${shellQuote(`${interpolate(row.key, vars)}: ${interpolate(row.value || "", vars)}`)}`);
  }
  if (!g.use_reflection && (g.proto_files || []).length) {
    for (const file of g.proto_files) lines.push(`-proto ${shellQuote(file.name)}`);
  }
  const message = interpolate(g.message || "", vars).trim();
  if (message) {
    const parsed = tryParseJson(message);
    const compact = parsed.ok ? JSON.stringify(parsed.value) : message;
    lines.push(`-d ${shellQuote(compact)}`);
  }
  lines.push(shellQuote(interpolate(req.url || "", vars)));
  const method = g.service && g.method ? `${g.service}/${g.method}` : "<service>/<method>";
  lines.push(method);
  return lines.join(" \\\n  ");
}

function generateCode(language, req, vars) {
  if (req.protocol === "grpc") return grpcurlCommand(req, vars);
  if (language === "curl") return requestToCurl(req, vars);
  const resolved = resolveForCodegen(req, vars);
  switch (language) {
    case "go":
      return codegenGo(resolved);
    case "java-http":
      return codegenJavaHttp(resolved);
    case "java-okhttp":
      return codegenJavaOkHttp(resolved);
    case "python":
      return codegenPython(resolved);
    case "python-http":
      return codegenPythonHttp(resolved);
    case "js-fetch":
      return codegenFetch(resolved);
    default:
      return requestToCurl(req, vars);
  }
}
