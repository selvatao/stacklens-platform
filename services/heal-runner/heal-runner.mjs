// StackLens auto-heal runner for Docker hosts. No dependencies: Node 18+ and the Docker socket.
//
// It asks StackLens for actions a person has approved, carries out the ones it allows, and reports back.
// It only connects out to StackLens; nothing connects in to it.
//
// Settings (environment):
//   STACKLENS_URL            e.g. https://stacklens.example.com (or http://host.docker.internal:4001 locally)
//   STACKLENS_RUNNER_TOKEN   the runner token from Integrations → Auto-heal (slr_…)
//   HEAL_ALLOWED_CONTAINERS  comma-separated container names this runner may act on; everything else is refused
//   DOCKER_SOCKET            default /var/run/docker.sock
//   POLL_SECONDS             default 5
//
// Actions (the only ones it will ever run):
//   restart_container   docker restart <container>
//   clear_directory     empties a folder under /tmp, /var/tmp or /var/cache inside <container>
//                       (the folder itself is kept, and mounted volumes inside it are not touched)

import http from "node:http";

const URL_BASE = (process.env.STACKLENS_URL || "").replace(/\/+$/, "");
const TOKEN = process.env.STACKLENS_RUNNER_TOKEN || "";
const ALLOWED = new Set((process.env.HEAL_ALLOWED_CONTAINERS || "").split(",").map((s) => s.trim()).filter(Boolean));
const SOCKET = process.env.DOCKER_SOCKET || "/var/run/docker.sock";
const POLL_MS = Math.max(2, Number(process.env.POLL_SECONDS || 5)) * 1000;
const CLEARABLE_ROOTS = ["/tmp", "/var/tmp", "/var/cache"];

if (!URL_BASE || !TOKEN.startsWith("slr_")) {
  console.error("Set STACKLENS_URL and STACKLENS_RUNNER_TOKEN (slr_…)");
  process.exit(1);
}
if (ALLOWED.size === 0) {
  console.error("Set HEAL_ALLOWED_CONTAINERS to the containers this runner may act on");
  process.exit(1);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- Docker Engine API over the unix socket ----------

function docker(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      { socketPath: SOCKET, method, path, headers: data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {} },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      },
    );
    req.setTimeout(60_000, () => req.destroy(new Error("Docker did not answer within 60 s")));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

/** Docker's exec output without a TTY is framed: 8-byte header (stream, size) then the bytes. */
function demux(buf) {
  let out = "";
  for (let i = 0; i + 8 <= buf.length; ) {
    const size = buf.readUInt32BE(i + 4);
    out += buf.subarray(i + 8, i + 8 + size).toString("utf8");
    i += 8 + size;
  }
  return out;
}

function checkPath(path) {
  const p = String(path || "").replace(/\/+$/, "");
  if (!p.startsWith("/") || p.split("/").includes("..") || /[\0\n]/.test(p)) throw new Error("Refused: not an absolute path");
  if (!CLEARABLE_ROOTS.some((r) => p === r || p.startsWith(r + "/"))) throw new Error(`Refused: only folders under ${CLEARABLE_ROOTS.join(", ")}`);
  return p;
}

async function restartContainer(name) {
  const r = await docker("POST", `/containers/${encodeURIComponent(name)}/restart?t=10`);
  if (r.status !== 204) throw new Error(`Docker said ${r.status}: ${r.body.toString().slice(0, 200)}`);
  return `Restarted ${name}`;
}

async function clearDirectory(name, path) {
  const dir = checkPath(path);
  // The path is passed as an argument, never pasted into the shell command. -xdev keeps to that filesystem.
  const script =
    'n=$(find "$1" -xdev -mindepth 1 | wc -l); find "$1" -xdev -mindepth 1 -delete && echo "Removed $n item(s) from $1"; df -h "$1" | tail -1';
  const created = await docker("POST", `/containers/${encodeURIComponent(name)}/exec`, {
    Cmd: ["sh", "-c", script, "sh", dir],
    AttachStdout: true,
    AttachStderr: true,
  });
  if (created.status !== 201) throw new Error(`Docker said ${created.status}: ${created.body.toString().slice(0, 200)}`);
  const { Id } = JSON.parse(created.body.toString());
  const started = await docker("POST", `/exec/${Id}/start`, { Detach: false, Tty: false });
  const output = demux(started.body).trim();
  const inspect = JSON.parse((await docker("GET", `/exec/${Id}/json`)).body.toString());
  if (inspect.ExitCode !== 0) throw new Error(`Exit code ${inspect.ExitCode}: ${output.slice(0, 500)}`);
  return output;
}

async function run(action) {
  if (!ALLOWED.has(action.target)) throw new Error(`Refused: ${action.target} is not in HEAL_ALLOWED_CONTAINERS`);
  if (action.action === "restart_container") return restartContainer(action.target);
  if (action.action === "clear_directory") return clearDirectory(action.target, action.path);
  throw new Error(`Refused: unknown action ${action.action}`);
}

// ---------- StackLens ----------

async function api(path, body) {
  const res = await fetch(`${URL_BASE}/api/heal${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`StackLens said ${res.status}: ${json.error || ""}`);
  return json;
}

let warnedOffline = false;
/** Results StackLens has not accepted yet (it was unreachable or busy). Sent again before each poll. */
const unreported = [];

async function sendUnreported() {
  while (unreported.length > 0) {
    const r = unreported[0];
    try {
      await api(`/runner/actions/${r.id}/result`, { ok: r.ok, output: r.output, durationMs: r.durationMs });
      unreported.shift();
    } catch (err) {
      // 409: StackLens already gave up on this action (it timed out); nothing more to report.
      if (/said 409/.test(err.message)) unreported.shift();
      else throw err;
    }
  }
}

async function tick() {
  let actions = [];
  try {
    await sendUnreported();
  } catch (err) {
    if (!warnedOffline) log("Cannot report results yet:", err.message);
    warnedOffline = true;
    return;
  }
  try {
    ({ actions } = await api("/runner/poll"));
    if (warnedOffline) log("Connected to StackLens again");
    warnedOffline = false;
  } catch (err) {
    if (!warnedOffline) log("Cannot reach StackLens:", err.message);
    warnedOffline = true;
    return;
  }
  for (const action of actions) {
    log(`Action #${action.id}: ${action.action} on ${action.target}${action.path ? " " + action.path : ""}`);
    let ok = false;
    let output = "";
    const started = Date.now();
    try {
      output = await run(action);
      ok = true;
      log(`Action #${action.id} done: ${output}`);
    } catch (err) {
      output = err.message;
      log(`Action #${action.id} failed: ${output}`);
    }
    unreported.push({ id: action.id, ok, output, durationMs: Date.now() - started });
  }
  try {
    await sendUnreported();
  } catch (err) {
    log("Could not report result yet, will retry:", err.message);
  }
}

log(`Heal runner started. StackLens: ${URL_BASE}. May act on: ${[...ALLOWED].join(", ")}`);
// One poll at a time: the next starts POLL_MS after the previous one finished.
async function loop() {
  try {
    await tick();
  } finally {
    setTimeout(loop, POLL_MS);
  }
}
loop();
