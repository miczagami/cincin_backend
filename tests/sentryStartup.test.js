/**
 * The error-monitoring SDK starts from env (src/instrument.js, loaded with `node --import`).
 * Without SENTRY_DSN it never starts, so the API runs exactly as it does without Sentry.
 */
const SENTRY_VARS = ["SENTRY_DSN", "SENTRY_ENVIRONMENT", "SENTRY_RELEASE", "NODE_ENV"];
const savedEnv = Object.fromEntries(SENTRY_VARS.map((name) => [name, process.env[name]]));

// A DSN whose ingest host refuses connections, so nothing leaves the machine
const UNREACHABLE_DSN = "http://publickey@127.0.0.1:9/1";

// Load instrument.js the way the start command does: once, in a fresh module registry.
// Unset variables are set empty, so a developer's .env (dotenv never overrides) can't fill them.
function startInstrumented(env) {
  for (const name of SENTRY_VARS) process.env[name] = "";
  Object.assign(process.env, env);
  let Sentry;
  jest.isolateModules(() => {
    Sentry = require("@sentry/node");
    require("../src/instrument");
  });
  return Sentry;
}

let Sentry;
afterEach(async () => {
  await Sentry?.close(0);
  Object.assign(process.env, savedEnv);
  for (const name of SENTRY_VARS) if (savedEnv[name] === undefined) delete process.env[name];
});

test("with no SENTRY_DSN, the SDK is not started", () => {
  Sentry = startInstrumented({ NODE_ENV: "production" });

  expect(Sentry.getClient()).toBeUndefined();
  expect(Sentry.isInitialized()).toBe(false);
});

test("an empty SENTRY_DSN counts as unset", () => {
  Sentry = startInstrumented({ SENTRY_DSN: "  ", NODE_ENV: "production" });

  expect(Sentry.getClient()).toBeUndefined();
});

test("with SENTRY_DSN set, the SDK starts with the DSN, environment and release from env", () => {
  Sentry = startInstrumented({
    SENTRY_DSN: UNREACHABLE_DSN,
    SENTRY_ENVIRONMENT: "production",
    SENTRY_RELEASE: "cincin-api@4f2c1e0",
    NODE_ENV: "production",
  });

  const options = Sentry.getClient()?.getOptions();
  expect(options).toMatchObject({
    dsn: UNREACHABLE_DSN,
    environment: "production",
    release: "cincin-api@4f2c1e0",
  });
});

test("the environment falls back to NODE_ENV when SENTRY_ENVIRONMENT is unset", () => {
  Sentry = startInstrumented({ SENTRY_DSN: UNREACHABLE_DSN, NODE_ENV: "staging" });

  expect(Sentry.getClient()?.getOptions().environment).toBe("staging");
});
