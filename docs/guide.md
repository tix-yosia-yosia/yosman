# Yosman guide

Feature reference. For installation see [Getting started](getting-started.md). For a step-by-step walkthrough see the [Tutorial](tutorial.md).

## Builder

The active request editor.

| Control | Description |
| --- | --- |
| Name | Label in the tab and sidebar |
| Method | GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS |
| URL | May contain `{{variables}}` — double-click a `{{variable}}` to see and edit its value |
| **Send** | Send the request (`Ctrl+Enter`) |
| **Saved** | The workspace autosaves; this button forces a save |
| **Save As** | Save a copy under a new name / location |
| **</> Code** | Generate the request as cURL, Go (net/http), Java (HttpClient or OkHttp), Python (requests or http.client) or JavaScript (fetch). Untick **Resolve variables** to keep `{{placeholders}}` in the snippet |

### Request tabs

**Params** — query string. Unchecked rows are not sent.

**Auth**

| Type | Behavior |
| --- | --- |
| No Auth | Does not add credentials |
| Bearer Token | `Authorization: Bearer …` header |
| Basic Auth | Basic header (username/password) |
| API Key | Header or query, per **Add to** |

**Headers** — key/value pairs. Content-Type is set automatically for JSON, urlencoded, and multipart.

**Body**

| Type | When to use |
| --- | --- |
| None | GET/HEAD, or no payload |
| JSON | Object/array; **Format JSON** pretty-prints |
| Raw | Free-form text |
| x-www-form-urlencoded | One `key=value` per line |
| multipart/form-data | One `key=value` per line, sent as multipart |

**Scripts** — two editors, **Pre-request** (runs before the request is sent) and **Post-response** (runs after the response arrives), with a snippets list on the right. A green dot marks the editors that contain code. See [JavaScript scripts](#javascript-scripts).

**Mock** — status, delay (ms), and body returned by the mock server when enabled.

**Description** — text shown in the Docs view.

### Response panel

- Colored status badge (2xx green, 3xx blue, 4xx yellow, 5xx red)
- Timing (ms) and body size
- **Pretty / Raw / Preview** — Preview renders HTML in an isolated iframe
- **Headers** — all response headers
- **Test Results** — `pm.test` results from both scripts
- **Console** — `console.log` / `warn` / `error` output from both scripts

## Collections

Tree structure: collection → folder → request.

Right-click:

| Item | Actions |
| --- | --- |
| Collection | New request, New gRPC request, New folder, Import cURL, Run collection, Duplicate, Rename, Export (Postman v2.1 or Yosman JSON), Delete |
| Folder | New request, New gRPC request, New folder, Import cURL, Run folder, Duplicate, Rename, Delete |
| Request | Duplicate, Save as…, Generate code…, Copy as cURL, Rename, Delete |

**Duplicate** on a collection copies it with every folder, request, script and collection variable into a new, independent collection.

Drag requests and folders to reorder them or move them between folders and collections. Sidebar search filters name, method, and URL.

## Environments and variables

The **Environments** view lists variable sets. The active environment is chosen in the header (or **Set active** in the Environments view). **Duplicate** copies an environment, **Export** saves it as a Postman environment file, **Import** opens the import dialog.

Reference variables as `{{baseUrl}}`. There are three scopes; when names clash the higher one wins:

1. Runner data file row (only during a collection run)
2. Environment (the active one)
3. Collection variables
4. Globals

**Variables** (top bar) opens a drawer with the current values of all three scopes for the open request. **Double-click a key or value to edit it** — Enter saves, Esc cancels — or use **+ Add variable**. Values set by scripts appear there right after the request runs.

In the request editor, **double-click any `{{variable}}`** (URL, params, headers, body, auth, gRPC message) to open a quick editor showing which scope it comes from, its current value, and where to save a new value. Built-in dynamic variables (`{{$guid}}`, `{{$timestamp}}`, …) show their value but can't be edited.

## Runner

Open it from the **Runner** tab, or right-click a collection → **Run collection** (or a folder → **Run folder**, which preselects just that folder's requests).

| Setting | Description |
| --- | --- |
| Run order | Tick the requests to run; drag to reorder. **All / None / Reset** |
| Environment | Environment used for the run |
| Iterations | Repeat the run 1–999,999,999 times |
| Delay (ms) | Pause between requests |
| Data file | CSV (header row = variable names) or JSON array of objects. One row per iteration; values are available as `{{column}}` and `pm.iterationData.get("column")`. Choosing a file sets Iterations to the row count |
| Stop the run on the first failure | Stop as soon as a request errors, returns 4xx/5xx (non-OK for gRPC) or fails a test |
| Keep variable values set by scripts | Untick to restore environment, collection and global variables after the run |

Results stream in live with a summary (requests, passed, failed, tests, average response time, duration) and **All / Passed / Failed** filters. Click a result to see its tests, request, response headers and body, and console output. **Export results** saves a JSON report. **Stop** ends a run early.

Scripts can control the order with `pm.execution.setNextRequest("Request name")` (or `postman.setNextRequest`); `null` ends the current iteration.

## Docs

Docs are built from name, method, URL, description, auth, sample body, and whether tests exist. **Print / save PDF** uses the system print dialog.

## Mock server

While Yosman is running, mocks are available at:

```
http://127.0.0.1:<port>/mock/<collection-id>/<path>
```

`<port>` matches the window port (usually 8765, or the next free one if that is taken).

Matching: HTTP method + request URL path (after interpolating `{{origin}}` / `{{baseUrl}}`). `{{variable}}` or `:id` segments are treated as wildcards.

Delay is capped at 10 seconds.

## Import and export

**Import** (sidebar) opens a dialog with three sources:

- **File** — drop files or whole folders, or choose several files at once. You can also drop files anywhere on the window.
- **Raw text** — paste JSON, YAML or a cURL command.
- **Link** — fetch a URL (fetched by Yosman, so CORS doesn't matter).

Everything detected is listed first, with its type and size, so you can untick items before importing. Nothing in the current workspace is overwritten unless you import a Yosman workspace file and pick **Replace**.

| Format | What is imported |
| --- | --- |
| Postman Collection v2.1 / v2.0 / v1 | Folders, requests, headers, query, path variables (`:id` → saved value), auth (inherit / none / bearer / basic / API key / OAuth 2 token), body, scripts (collection and folder scripts are merged into each request), collection variables, first saved example → mock |
| Postman environment / globals | Variables (environment as a new environment, globals merged into Globals) |
| Postman data dump | All collections, environments and globals in it |
| OpenAPI 3.x / Swagger 2.0 (JSON or YAML) | One request per operation, grouped in folders by tag; `{{baseUrl}}` collection variable from `servers`; path/query/header parameters; example JSON bodies from examples or schemas; security → auth; first 2xx example → mock |
| Insomnia v4 export | Workspaces, folders, requests, auth, and environments (`{{ _.var }}` becomes `{{var}}`) |
| Yosman workspace / collection | Merge (default) or replace the workspace |
| cURL | One request, added to the collection or folder you choose |

Collection variables become collection variables (as in Postman). Tick **Also create an environment from each collection's variables** if you prefer an environment.

**Export**: right-click a collection → **Export (Postman v2.1)** produces a file Postman can import (gRPC requests are left out), or **Export (Yosman JSON)**. Environments export as Postman environment files. **Export workspace** (sidebar) saves everything.

### Postman Environment

Files with `_postman_variable_scope: environment` or a `values` list.

### cURL

Supports common flags: `-X` / `--request`, `-H` / `--header`, `-d` / `--data` / `--data-raw`, `--data-urlencode`, `-F` / `--form`, `--json`, `-u` / `--user`, `--oauth2-bearer`, `-G`, `-I`, `--url`, plus line continuations `\`, `` ` ``, and `^`.

### Yosman workspace

**Export workspace** produces JSON with all collections and environments. Importing the same file overwrites the current workspace.

## JavaScript scripts

Pre-request scripts run before the request is sent; post-response scripts run after the response arrives. Both get the `pm` object:

```javascript
pm.test("name", function () { ... });
pm.expect(value).to.equal(x);
pm.response.code                       // HTTP status (gRPC: status code, 0 = OK)
pm.response.status                     // reason phrase (gRPC: status name)
pm.response.responseTime
pm.response.json()
pm.response.text()
pm.response.headers.get("Content-Type")
pm.response.to.have.status(200);       // chai-http style response assertions
pm.response.to.be.ok;                  // 2xx
pm.response.to.have.header("Content-Type");

pm.environment.get / set / unset / has / clear / toObject / replaceIn
pm.collectionVariables.get / set / unset / ...   // the request's collection
pm.globals.get / set / unset / ...
pm.iterationData.get("column")         // runner data file row
pm.variables.get("key")                // data row → environment → collection → globals
pm.variables.replaceIn("{{baseUrl}}/x/{{$guid}}")

pm.request.headers.upsert({ key: "X-Id", value: "1" })   // pre-request: change headers
pm.request.headers.remove("X-Old")
pm.info.requestName / iteration / iterationCount / eventName

pm.sendRequest("https://example.com", (err, res) => { ... });
pm.sendRequest({ url, method: "POST", header: {...}, body: { mode: "raw", raw: "..." } }, cb);

pm.execution.setNextRequest("Request name");   // runner only
pm.execution.skipRequest();                    // pre-request: don't send
console.log(...)                               // shows in the Console tab
```

`pm.sendRequest` goes through Yosman's proxy, so any host works; the script waits for it (and for the callback) before results are reported.

Older Postman syntax also works: `postman.setEnvironmentVariable`, `postman.getEnvironmentVariable`, `postman.setGlobalVariable`, `postman.setNextRequest`, `tests["name"] = condition`, `responseBody`, `responseCode.code`, `responseHeaders`, `responseTime`, `environment`, `globals`, `data`.

`pm.expect(...)` supports chai's common BDD chain: language words (`to`, `be`, `have`, `and`, `not`, `deep`, ...), property assertions (`.true`, `.false`, `.null`, `.undefined`, `.exist`, `.empty`, `.NaN`, `.ok`), and methods (`.equal`, `.eql`, `.a`/`.an`, `.above`/`.gt`, `.below`/`.lt`, `.least`/`.gte`, `.most`/`.lte`, `.within`, `.include`/`.contain`, `.oneOf`, `.keys`, `.members`, `.property`, `.length`/`.lengthOf`, `.match`, `.string`, `.instanceOf`).

Variables set by a script are saved immediately (see the **Variables** drawer) and are used by later requests. If no environment is active, `pm.environment.set` values go to Globals. `pm.variables.set` writes to the environment.

Scripts run in the app's JavaScript sandbox, not in Node.js: `require(...)`, `CryptoJS`, `lodash` and `moment` are not available.

## gRPC

Right-click a collection or folder → **New gRPC request**.

1. Enter the server address (`localhost:50051`, `{{grpcHost}}`); tick **Use TLS** under **Settings** for TLS servers.
2. Under **Service definition**, keep **Server reflection** or switch to **Proto files** and add the `.proto` files (add every file it imports; Google well-known types are built in). Files can also be edited in place.
3. Click **Load methods** and pick a method. **Use example message** fills in a JSON template for the request message.
4. Edit the **Message** (JSON, `{{variables}}` allowed) and **Metadata**, then **Invoke** (`Ctrl+Enter`).

All four call types work: unary, server streaming (responses shown as a JSON array), client streaming and bidirectional streaming (send a JSON array of messages). The response shows the status (`0 OK`, `5 NOT_FOUND`, …) and details, response metadata and trailers, time, size and message count. Scripts work the same as for HTTP; `pm.response.code` is the gRPC status code. gRPC requests also run in the collection runner, and **</> Code** gives the equivalent `grpcurl` command.

TLS uses the system's trusted certificates; client certificates and custom CAs aren't supported yet.

## Shortcuts

| Key | Action |
| --- | --- |
| `Ctrl+Enter` | Send the active request (Invoke for gRPC), or import in the cURL dialog |
| `Esc` | Close dialogs, menus and the variable editor |
| `Tab` | Indent inside script, body and message editors |
| Double-click `{{var}}` | Edit that variable's value |

## Data and logs

| Path | Contents |
| --- | --- |
| `~/.yosman/workspace.json` | Collections, environments, history |
| `~/.yosman/yosman.log` | Log if the app cannot write to the console |
| `~/.yosman/webview2/` | WebView2 data on Windows (window cache) |

(Windows: replace `~` with `%USERPROFILE%`.)

Deleting `workspace.json` restores the sample collections the next time the app opens.

## Build executable

**macOS**

```bash
./build.sh
```

Output: `dist/Yosman.app`.

**Windows**

```powershell
.\build.bat
```

Output: `dist\Yosman.exe` (single file). Python and the project folder are not required on the target machine.

## Troubleshooting

**Window does not appear** — ensure WebView2 is installed (Edge component) on Windows. Check `yosman.log`.

**Request timeout / SSL failure** — the target API must be reachable from your machine. Mock Lab does not need internet.

**Postman import fails** — export as Collection v2.1 JSON, not a v2.0 dump or HTML.

**Port 8765 in use** — Yosman picks the next free port (up to 8794). The mock URL in the Mock view always shows the correct origin.

**cURL does not parse** — the command must start with `curl` or `curl.exe`. Paste it whole, including quotes.
