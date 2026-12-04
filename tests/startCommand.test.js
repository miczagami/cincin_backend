/**
 * The production start command (the Dockerfile's CMD) preloads error monitoring.
 * Runs the real command in a child process, with a local stand-in for Sentry's ingest
 * endpoint and an unreachable database, so any query fails with a 500.
 */
const { startIngest, startApi, runPreloaded } = require("./startedApi");

const NO_DATABASE = { DATABASE_URL: "postgresql://cincin:cincin@127.0.0.1:1/unreachable?connect_timeout=2" };

const login = (base, body) => fetch(`${base}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const CREDENTIALS = { email: "jane.doe@example.com", password: "hunter2-correct-horse" };

describe("with SENTRY_DSN set", () => {
  let ingest;
  let api;
  beforeAll(async () => {
    ingest = await startIngest();
    api = await startApi({ ...NO_DATABASE, SENTRY_DSN: ingest.dsn, SENTRY_ENVIRONMENT: "production" });
  }, 20000);
  afterAll(async () => {
    await api?.stop();
    ingest?.close();
  });

  test("a fault on an API route reaches Sentry, without the request body", async () => {
    const res = await login(api.base, CREDENTIALS);

    expect(res.status).toBe(500);
    // The other event: the live games the API couldn't resume when it started (no database)
    const events = await ingest.waitForEvents(2);
    const faults = events.filter((event) => event.request);
    expect(faults).toHaveLength(1);
    expect(faults[0]).toMatchObject({ environment: "production", request: { method: "POST" } });
    expect(JSON.stringify(events)).not.toContain("hunter2-correct-horse");
    expect(JSON.stringify(events)).not.toContain("jane.doe@example.com");
  }, 15000);

  test("the SDK starts with no warning about how it was loaded", () => {
    expect(api.output()).not.toContain("[Sentry]");
  });
});

describe("SIGTERM straight after a fault", () => {
  let ingest;
  let api;
  beforeAll(async () => {
    // A slow ingest: the event is still on its way when SIGTERM arrives
    ingest = await startIngest({ acknowledgeAfterMs: 500 });
    api = await startApi({ ...NO_DATABASE, SENTRY_DSN: ingest.dsn });
  }, 20000);
  afterAll(async () => {
    await api?.stop();
    ingest?.close();
  });

  test("sends the fault's event before the API exits, and exits cleanly", async () => {
    expect((await login(api.base, CREDENTIALS)).status).toBe(500);

    expect(await api.stop()).toBe(0);
    expect(api.output()).toContain("[Server] HTTP server closed");
    expect(ingest.events().filter((event) => event.request)).toHaveLength(1);
  }, 15000);
});

describe("with SENTRY_DSN set, but started without the preload", () => {
  let api;
  beforeAll(async () => {
    api = await startApi({ ...NO_DATABASE, SENTRY_DSN: "http://publickey@127.0.0.1:9/1" }, { preload: false });
  }, 20000);
  afterAll(() => api?.stop());

  test("the API warns that error monitoring isn't running", () => {
    expect(api.output()).toContain("[Sentry] SENTRY_DSN is set, but error monitoring isn't running");
  });
});

describe("with SENTRY_DSN unset", () => {
  let api;
  beforeAll(async () => {
    api = await startApi(NO_DATABASE);
  }, 20000);
  afterAll(() => api?.stop());

  test("the API answers a fault the same way, and logs nothing from Sentry", async () => {
    const res = await login(api.base, CREDENTIALS);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
    expect(api.output()).not.toContain("Sentry");
  }, 15000);
});

describe("an unhandled promise rejection (a round timer or disconnect callback failing)", () => {
  const REJECT = "setTimeout(() => {}, 5000); Promise.reject(new Error('round timer failed'));";

  test("without Sentry, Node stops the process", async () => {
    const { code } = await runPreloaded(REJECT, {});

    expect(code).toBe(1);
  }, 15000);

  test("with Sentry, it is reported and the process still stops, as it would without Sentry", async () => {
    const ingest = await startIngest();
    try {
      const { code } = await runPreloaded(REJECT, { SENTRY_DSN: ingest.dsn });

      expect(code).toBe(1);
      expect(ingest.events()).toEqual([
        expect.objectContaining({ exception: { values: [expect.objectContaining({ value: "round timer failed" })] } }),
      ]);
    } finally {
      ingest.close();
    }
  }, 15000);
});
