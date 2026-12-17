// Clinic check-in demo for StackLens: five small services that really call each other over HTTP, plus a
// Postgres billing database. Plain Node, no packages. SERVICE picks which one this container runs.
//
//   front-desk              two reception desks; one patient check-in every ROUND_SECONDS
//   checkin-api             the check-in flow: appointment → insurance → co-pay
//   appointments            confirms the booked appointment
//   insurance-verification  checks coverage and works out the co-pay
//   billing-service         records the co-pay in billing-db
//
// Every request carries one ID (x-request-id, e.g. CHK-20417) and every log line starts with it, so one
// check-in can be followed across all five services. IDs are digits only, so StackLens folds repeats of
// the same error into one row. All data is synthetic: encounter numbers, never patient details.
//
// Faults (see break.sh), each with a real cause:
//   billing-db stopped              → billing-service: "Database connection failed"   fix: restart billing-db
//   billing worker pool jammed      → billing-service: "Worker pool exhausted"        fix: restart billing-service
//   insurance payer slow (SIGUSR2)  → checkin-api: "insurance-verification timed out" no fix on our side
const http = require("http");
const net = require("net");

const SERVICE = process.env.SERVICE;
const PORT = 8080;
const ROUND_MS = Number(process.env.ROUND_SECONDS || 5) * 1000;
const ts = () => new Date().toISOString();
const log = (level, id, msg) => console.log(`${ts()} ${level.padEnd(5)} [${id}] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on("SIGTERM", () => { console.log(`${ts()} INFO  ${SERVICE} shutting down`); process.exit(0); });

// ---------- small HTTP helpers ----------
function serve(handler) {
  http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const id = req.headers["x-request-id"] || "CHK-0";
    const send = (status, data) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
    try { await handler(req, body ? JSON.parse(body) : {}, id, send); }
    catch (e) { log("ERROR", id, `${SERVICE} failed: ${e.message}`); send(500, { error: e.message }); }
  }).listen(PORT, () => console.log(`${ts()} INFO  ${SERVICE} listening on :${PORT}`));
}
async function call(host, path, id, payload, timeoutMs = 3000) {
  const started = Date.now();
  try {
    const r = await fetch(`http://${host}:${PORT}${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-request-id": id },
      body: JSON.stringify(payload ?? {}), signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: r.status, data: await r.json().catch(() => ({})), ms: Date.now() - started };
  } catch (e) {
    const timedOut = e.name === "TimeoutError" || e.name === "AbortError";
    return { status: 0, error: timedOut ? `timed out after ${timeoutMs} ms` : (e.cause?.code || e.message), ms: Date.now() - started };
  }
}

// ---------- one Postgres INSERT over the wire protocol (trust auth, no packages) ----------
function pgQuery(host, sql) {
  return new Promise((resolve) => {
    const sock = net.connect(5432, host);
    let buf = Buffer.alloc(0), sent = false, done = false;
    const finish = (r) => { if (!done) { done = true; sock.destroy(); resolve(r); } };
    sock.setTimeout(2500, () => finish({ error: `timed out connecting to ${host}:5432` }));
    sock.on("error", (e) => finish({ error: `${e.code || e.message} ${host}:5432` }));
    sock.on("connect", () => {
      const params = Buffer.from(`user\0postgres\0database\0billing\0application_name\0billing-service\0\0`);
      const head = Buffer.alloc(8); head.writeInt32BE(8 + params.length, 0); head.writeInt32BE(196608, 4);
      sock.write(Buffer.concat([head, params]));
    });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 5 && buf.length >= 1 + buf.readInt32BE(1)) {
        const type = String.fromCharCode(buf[0]), body = buf.subarray(5, 1 + buf.readInt32BE(1));
        buf = buf.subarray(1 + buf.readInt32BE(1));
        if (type === "E") {
          const f = {}; let i = 0;
          while (i < body.length && body[i] !== 0) { const k = String.fromCharCode(body[i]); const end = body.indexOf(0, i + 1); f[k] = body.toString("utf8", i + 1, end); i = end + 1; }
          return finish({ error: `${f.M} (SQLSTATE ${f.C})`, query: sent });
        }
        if (type === "Z") {
          if (sent) return finish({ ok: true });
          sent = true;
          const q = Buffer.from(sql + "\0"); const h = Buffer.alloc(5); h.write("Q"); h.writeInt32BE(4 + q.length, 1);
          sock.write(Buffer.concat([h, q]));
        }
      }
    });
  });
}

// ---------- the services ----------
const roles = {
  // Two reception desks. Each check-in gets a fresh request ID and a synthetic encounter number.
  "front-desk": async () => {
    let n = 20400 + Math.floor((Date.now() / 1000) % 500);
    await sleep(4000); // let the other services start
    for (;;) {
      n++;
      const id = `CHK-${n}`, desk = (n % 2) + 1, encounter = `E-${n}`;
      log("INFO", id, `Desk ${desk}: patient checking in · encounter ${encounter}`);
      const r = await call("checkin-api", "/check-in", id, { desk, encounter }, 6000);
      if (r.status === 200) log("INFO", id, `Desk ${desk}: confirmation shown · co-pay $${r.data.copay} · ${r.ms} ms`);
      else log("WARN", id, `Desk ${desk}: no confirmation · screen blank after ${r.ms} ms`);
      await sleep(ROUND_MS);
    }
  },

  "checkin-api": () => serve(async (_req, { desk, encounter }, id, send) => {
    log("INFO", id, `POST /check-in received · desk ${desk} · encounter ${encounter}`);
    const appt = await call("appointments", "/confirm", id, { encounter });
    if (appt.status !== 200) {
      log("ERROR", id, `appointments unavailable (${appt.status || appt.error}) · check-in incomplete`);
      return send(503, {});
    }
    const cover = await call("insurance-verification", "/verify", id, { encounter });
    if (cover.status !== 200) {
      log("ERROR", id, `insurance-verification ${cover.error || `returned ${cover.status}`} · check-in incomplete`);
      return send(503, {});
    }
    const bill = await call("billing-service", "/copay", id, { encounter, amount: cover.data.copay });
    if (bill.status !== 200) {
      log("ERROR", id, `billing-service unavailable (${bill.status || bill.error}) · co-pay not recorded · check-in incomplete`);
      return send(503, {});
    }
    log("INFO", id, `check-in complete · appointment ${appt.data.time} · invoice ${bill.data.invoice}`);
    send(200, { copay: cover.data.copay, invoice: bill.data.invoice });
  }),

  appointments: () => serve(async (_req, { encounter }, id, send) => {
    const slot = ["09:00", "09:20", "09:40", "10:00", "10:20", "10:40"][Number(encounter.slice(2)) % 6];
    log("INFO", id, `appointment confirmed · encounter ${encounter} · ${slot} · family medicine`);
    send(200, { time: slot });
  }),

  // SIGUSR2 makes the (simulated) payer slow: a fault outside our control that no restart fixes.
  "insurance-verification": () => {
    let slowPayer = false;
    process.on("SIGUSR2", () => { slowPayer = !slowPayer; });
    serve(async (_req, { encounter }, id, send) => {
      const n = Number(encounter.slice(2));
      const wait = slowPayer ? 4500 : 60 + (n % 7) * 25;
      if (!slowPayer && n % 9 === 0) { log("WARN", id, `payer response slow: 1400 ms · encounter ${encounter}`); await sleep(1400); }
      await sleep(wait);
      const copay = [20, 25, 30, 40][n % 4];
      log("INFO", id, `coverage verified · plan active · co-pay $${copay}`);
      send(200, { copay });
    });
  },

  // SIGUSR2 jams the worker pool (in memory only, so a restart clears it).
  "billing-service": () => {
    let jammed = false, waiting = 0;
    process.on("SIGUSR2", () => { jammed = true; });
    serve(async (_req, { encounter, amount }, id, send) => {
      if (jammed) {
        waiting++;
        log("ERROR", id, `Worker pool exhausted: 0 of 8 workers free, ${40 + (waiting % 50)} requests waiting · co-pay rejected`);
        return send(503, {});
      }
      const invoice = `INV-${encounter.slice(2)}`;
      const r = await pgQuery("billing-db",
        "CREATE TABLE IF NOT EXISTS copays (id serial PRIMARY KEY, invoice text, encounter text, amount numeric, created_at timestamptz DEFAULT now()); " +
        `INSERT INTO copays (invoice, encounter, amount) VALUES ('${invoice}', '${encounter}', ${Number(amount) || 0})`);
      if (!r.ok) {
        log("ERROR", id, `${r.query ? "Database query failed" : "Database connection failed"}: ${r.error} · co-pay not recorded`);
        return send(503, {});
      }
      log("INFO", id, `co-pay $${amount} recorded in billing-db · invoice ${invoice}`);
      send(200, { invoice });
    });
  },
};

if (!roles[SERVICE]) { console.error(`Set SERVICE to one of: ${Object.keys(roles).join(", ")}`); process.exit(1); }
roles[SERVICE]();
