// Demo service for StackLens: a checkout API that is healthy until you break it (see break.sh).
// Plain Node, no packages. Logs a round every ROUND_SECONDS, like a busy service would.
//
// Faults it can show, each with a real cause and a real fix:
//   disk  /tmp/cache fills up        -> "FATAL disk write failed: No space left on device"   fix: empty /tmp/cache
//   db    orders-db container down   -> "Database connection failed: ..."                     fix: restart orders-db
//   stuck worker pool jams (SIGUSR2) -> "Worker pool exhausted: ..."                          fix: restart checkout-app
// Plus an occasional one-off payment timeout that no runbook fixes (left for a person / AI suggestion).
const fs = require("fs");
const net = require("net");

const ROUND_MS = Number(process.env.ROUND_SECONDS || 5) * 1000;
const DB_HOST = process.env.DB_HOST || "orders-db";
const CACHE_DIR = "/tmp/cache";
const CACHE_LIMIT = 512 * 1024; // the "disk" is full once the cache folder holds more than this

let round = 0;
let stuck = false; // in memory only, so a container restart clears it
const ts = () => new Date().toISOString();
const log = (level, msg) => console.log(`${ts()} ${level.padEnd(5)} ${msg}`);
const json = (level, msg, extra = {}) => console.log(JSON.stringify({ level, time: ts(), msg, service: "checkout-app", ...extra }));

fs.mkdirSync(CACHE_DIR, { recursive: true });
process.on("SIGUSR2", () => { stuck = true; });
process.on("SIGTERM", () => { log("INFO", "shutting down"); process.exit(0); });

function cacheBytes() {
  let total = 0;
  for (const f of fs.readdirSync(CACHE_DIR)) {
    try { total += fs.statSync(`${CACHE_DIR}/${f}`).size; } catch {}
  }
  return total;
}

// One INSERT over the Postgres wire protocol (trust auth, no packages).
function pgQuery(sql) {
  return new Promise((resolve) => {
    const sock = net.connect(5432, DB_HOST);
    let buf = Buffer.alloc(0), sent = false, failure = null, done = false;
    const finish = (r) => { if (!done) { done = true; sock.destroy(); resolve(r); } };
    sock.setTimeout(3000, () => finish({ error: `timed out after 3000ms connecting to ${DB_HOST}:5432` }));
    sock.on("error", (e) => finish({ error: `${e.code || e.message} ${DB_HOST}:5432` }));
    sock.on("connect", () => {
      const params = Buffer.from("user\0postgres\0database\0orders\0application_name\0checkout-app\0\0");
      const head = Buffer.alloc(8); head.writeInt32BE(8 + params.length, 0); head.writeInt32BE(196608, 4);
      sock.write(Buffer.concat([head, params]));
    });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 5 && buf.length >= 1 + buf.readInt32BE(1)) {
        const type = String.fromCharCode(buf[0]), body = buf.subarray(5, 1 + buf.readInt32BE(1));
        buf = buf.subarray(1 + buf.readInt32BE(1));
        if (type === "R" && body.readInt32BE(0) !== 0) return finish({ error: "database asked for a password" });
        if (type === "E") {
          const f = {}; let i = 0;
          while (i < body.length && body[i] !== 0) { const k = String.fromCharCode(body[i]); const end = body.indexOf(0, i + 1); f[k] = body.toString("utf8", i + 1, end); i = end + 1; }
          failure = `${f.M} (SQLSTATE ${f.C})`;
          if (!sent) return finish({ error: failure });
        }
        if (type === "Z") {
          if (!sent) {
            sent = true;
            const q = Buffer.from(sql + "\0"); const h = Buffer.alloc(5); h.write("Q"); h.writeInt32BE(4 + q.length, 1);
            sock.write(Buffer.concat([h, q]));
          } else {
            sock.write(Buffer.from([0x58, 0, 0, 0, 4])); // Terminate
            return finish(failure ? { error: failure, query: true } : { ok: true });
          }
        }
      }
    });
  });
}

async function cycle() {
  round++;
  const order = `A-${10000 + round}`;
  log("INFO", `POST /checkout ${order} received`);

  if (stuck) {
    log("ERROR", `Worker pool exhausted: 0 of 8 workers free, ${40 + round % 50} requests waiting (order ${order} rejected)`);
    return;
  }
  if (cacheBytes() > CACHE_LIMIT) {
    log("FATAL", `disk write failed: No space left on device (${CACHE_DIR}), order ${order} not saved`);
    return;
  }
  // Every round writes a little to the cache, like a real receipt cache would.
  fs.writeFileSync(`${CACHE_DIR}/receipt-${round % 20}.txt`, `receipt ${order}\n`);

  const r = await pgQuery("CREATE TABLE IF NOT EXISTS orders (id serial PRIMARY KEY, ref text, total numeric, created_at timestamptz DEFAULT now()); " +
    `INSERT INTO orders (ref, total) VALUES ('${order}', 42)`);
  if (!r.ok) {
    json("error", r.query ? `Database query failed: ${r.error}` : `Database connection failed: ${r.error}`, { order });
    return;
  }
  json("info", "order saved to orders-db", { order, ms: 20 + (round * 7) % 60 });

  if (round % 6 === 0) log("WARN", "inventory lookup slow: 1800ms");
  // A one-off upstream timeout now and then: real, but nothing for auto-heal to fix.
  if (round % 24 === 0) log("ERROR", `Payment gateway timeout after 30000ms for order ${order}`);
}

log("INFO", `checkout-app started, one round every ${ROUND_MS / 1000}s`);
cycle();
setInterval(cycle, ROUND_MS);
