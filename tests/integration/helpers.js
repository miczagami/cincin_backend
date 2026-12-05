/**
 * Helpers for API smoke tests: an in-process HTTP + Socket.io server and a small fetch client.
 */
const http = require("http");
const bcrypt = require("bcryptjs");
const { io: ioClient } = require("socket.io-client");

const app = require("../../src/app");
const prisma = require("../../src/config/database");
const { initSocketServer, closeSocketServer } = require("../../src/config/socketServer");

const PASSWORD = "TestPass1";

// `options` go to the socket server (initSocketServer), e.g. a shorter reconnect window.
// comeBack(token, gameId): a player opens the game again on a new socket (a reload, or the app
// reopened) and joins its room. Resolves to the game:end-failed events it is told on joining. Its
// sockets stay open until closeComeBacks().
async function startServer(options) {
  const httpServer = http.createServer(app);
  const io = initSocketServer(httpServer, options);
  app.set("io", io);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${httpServer.address().port}`;
  const cameBack = [];

  return {
    url,
    async comeBack(token, gameId) {
      const socket = await connectSocket(url, token);
      cameBack.push(socket);
      const told = record(socket, "game:end-failed");
      await socket.timeout(10000).emitWithAck("game:join", { gameId });
      return told;
    },
    closeComeBacks: () => cameBack.splice(0).forEach((socket) => socket.close()),
    // As the API shuts down: the server's deadlines stop with it
    close: async () => {
      cameBack.splice(0).forEach((socket) => socket.close());
      await closeSocketServer();
      httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}

/** Minimal JSON client: returns { status, body } and never throws on HTTP errors. */
function client(baseUrl) {
  async function request(method, path, { body, token, headers = {} } = {}) {
    const res = await fetch(`${baseUrl}/api${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.status, body: parsed };
  }

  const api = {
    get: (path, opts) => request("GET", path, opts),
    post: (path, body, opts = {}) => request("POST", path, { ...opts, body }),
    patch: (path, body, opts = {}) => request("PATCH", path, { ...opts, body }),
    put: (path, body, opts = {}) => request("PUT", path, { ...opts, body }),
    delete: (path, opts) => request("DELETE", path, opts),

    async login(email, password = PASSWORD) {
      const res = await api.post("/auth/login", { email, password });
      if (res.status !== 200) throw new Error(`login ${email} → ${res.status} ${JSON.stringify(res.body)}`);
      return res.body.accessToken;
    },
  };
  return api;
}

let counter = 0;
/** Create a user directly in the database (unique email), defaulting to a fully verified free user. */
async function createUser({ emailVerified = true, ageVerified = true, tier = "FREE", name } = {}) {
  counter += 1;
  const email = `smoke${Date.now()}${counter}@test.com`;
  const user = await prisma.user.create({
    data: {
      email,
      displayName: name || `Smoke ${counter}`,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
      authProvider: "EMAIL",
      emailVerified,
      emailVerifiedAt: emailVerified ? new Date() : null,
      ageVerified,
      ageVerifiedAt: ageVerified ? new Date() : null,
      subscriptionTier: tier,
    },
  });
  return { ...user, password: PASSWORD };
}

/** A game code for a game a test creates directly in the database. */
function newGameCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

/** Connect an authenticated socket and wait for the handshake. */
function connectSocket(url, token) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(url, { auth: { token }, transports: ["websocket"], reconnection: false });
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", reject);
  });
}

/** Emit with an ack, rejecting on { success: false }. */
function emitAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(10000).emit(event, payload, (err, res) => {
      if (err) reject(err);
      else if (res?.success === false) reject(new Error(res.error));
      else resolve(res);
    });
  });
}

/** Resolve with the next event matching the predicate. */
function nextEvent(socket, event, predicate = () => true, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timed out waiting for ${event}`));
    }, timeoutMs);
    function handler(data) {
      if (!predicate(data)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    }
    socket.on(event, handler);
  });
}

/** Every `event` the socket receives from now on, in the order it gets them. */
function record(socket, event) {
  const received = [];
  socket.on(event, (data) => received.push(data));
  return received;
}

/**
 * Make the database slow to write, or refuse writes, as a slow or dropped connection would, until
 * clearWriteFault(). Each write of `op` ("INSERT" or "UPDATE") to `table` (e.g. "sponsored_bonuses") of
 * a row that matches `where` (SQL on NEW) is refused after `afterSeconds`: the first `times` of them
 * (every one, without `times`). With `refuse: false`, each takes `afterSeconds` and goes through.
 * faultedWriteStarted() waits until such a write has started. One fault at a time.
 */
let faultedTable = null;
async function faultWrites({ op, table, where, times, afterSeconds = 0, refuse = true }) {
  await prisma.$executeRawUnsafe("CREATE SEQUENCE IF NOT EXISTS test_write_fault_refusals");
  // A sequence counts outside the writing transaction, so the test sees a write start at once
  await prisma.$executeRawUnsafe("CREATE SEQUENCE IF NOT EXISTS test_write_fault_started");
  const refused = !refuse ? "FALSE"
    : times === undefined ? "TRUE" : `nextval('test_write_fault_refusals') <= ${Number(times)}`;
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION test_write_fault() RETURNS trigger AS $$
    BEGIN
      IF ${where} THEN
        PERFORM nextval('test_write_fault_started');
        IF ${refused} THEN
          PERFORM pg_sleep(${Number(afterSeconds)});
          RAISE EXCEPTION 'write refused';
        END IF;
        PERFORM pg_sleep(${refuse ? 0 : Number(afterSeconds)});
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER test_write_fault BEFORE ${op} ON ${table}
    FOR EACH ROW EXECUTE FUNCTION test_write_fault()`);
  faultedTable = table;
}

/**
 * Resolves once a write faultWrites slows or refuses has started, so an action sent next comes
 * while that write is still running (for its `afterSeconds`).
 */
async function faultedWriteStarted(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [{ started }] = await prisma.$queryRawUnsafe("SELECT is_called AS started FROM test_write_fault_started");
    if (started) return;
    if (Date.now() > deadline) throw new Error("timed out waiting for a faulted write to start");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// The advisory lock holdWrites holds a write on, while the test holds it
const HOLD_LOCK = 3600036;

/**
 * Hold each write of `op` to `table` of a row that matches `where` (SQL on NEW) until the returned
 * release() is called: the write waits with its row locked, so an action sent meanwhile comes while
 * it is still running, however slow either is. faultedWriteStarted() waits until such a write has
 * started. Undo with release(), then clearWriteFault().
 */
async function holdWrites({ op, table, where }) {
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  let taken;
  const lockTaken = new Promise((resolve) => { taken = resolve; });
  // An interactive transaction keeps one connection, which holds the lock until the transaction ends
  const holding = prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${HOLD_LOCK})`);
    taken();
    await released;
  }, { timeout: 60000 });
  await Promise.race([lockTaken, holding]);
  await prisma.$executeRawUnsafe("CREATE SEQUENCE IF NOT EXISTS test_write_fault_started");
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION test_write_fault() RETURNS trigger AS $$
    BEGIN
      IF ${where} THEN
        PERFORM nextval('test_write_fault_started');
        PERFORM pg_advisory_xact_lock_shared(${HOLD_LOCK});
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER test_write_fault BEFORE ${op} ON ${table}
    FOR EACH ROW EXECUTE FUNCTION test_write_fault()`);
  faultedTable = table;
  return async () => {
    release();
    await holding;
  };
}

/**
 * Resolves once another write is waiting for a row a held or slowed write has locked, so that
 * write's transaction decides what the waiting one finds.
 */
async function writeWaitingForRow(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [{ waiting }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`);
    if (waiting > 0) return;
    if (Date.now() > deadline) throw new Error("timed out waiting for a write to wait for a locked row");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Undo faultWrites: the database writes as it should again. */
async function clearWriteFault() {
  if (faultedTable) await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS test_write_fault ON ${faultedTable}`);
  faultedTable = null;
  await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS test_write_fault");
  await prisma.$executeRawUnsafe("DROP SEQUENCE IF EXISTS test_write_fault_refusals");
  await prisma.$executeRawUnsafe("DROP SEQUENCE IF EXISTS test_write_fault_started");
}

/**
 * The Stripe SDK with the calls that would reach Stripe's servers replaced by `api`'s (e.g.
 * { customers: { del: jest.fn() } }), the rest real: webhook signatures, errors. For a suite's
 * jest.mock("stripe", () => require("./helpers").stripeWithMockedCalls(mockStripeApi)).
 */
function stripeWithMockedCalls(api) {
  const Actual = jest.requireActual("stripe");
  function Stripe(...args) {
    return Object.assign(new Actual(...args), api);
  }
  Stripe.errors = Actual.errors;
  return Stripe;
}

/** Resolves once `check()` (or the promise it returns) holds, checked every 50 ms, for up to `timeoutMs`. */
async function waitFor(check, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

module.exports = {
  waitFor, startServer, client, createUser, newGameCode, connectSocket, emitAck, nextEvent, record, faultWrites, faultedWriteStarted,
  holdWrites, writeWaitingForRow, clearWriteFault, stripeWithMockedCalls, prisma, PASSWORD,
};
