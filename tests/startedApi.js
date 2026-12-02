/**
 * Run the API with the production start command (the Dockerfile's CMD) in a child process,
 * next to a local stand-in for Sentry's ingest endpoint that records every envelope.
 */
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { envelopeItems, waitForItems } = require("./envelopes");

const ROOT = path.join(__dirname, "..");
const [command, ...args] = JSON.parse(fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8").match(/^CMD (\[.*\])$/m)[1]);

function freePort() {
  return new Promise((resolve) => {
    const probe = http.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Records every envelope the SDK sends, as Sentry's ingest endpoint would receive it. An envelope
// counts once the ingest has acknowledged it to the SDK; with `acknowledgeAfterMs`, that takes as
// long, and one whose sender has gone by then (the API exited without waiting) doesn't count.
async function startIngest({ acknowledgeAfterMs = 0 } = {}) {
  const envelopes = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => setTimeout(() => {
      if (req.socket.destroyed) return;
      envelopes.push(body);
      res.end("{}");
    }, acknowledgeAfterMs));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const events = () => envelopeItems(envelopes, "event");
  return {
    dsn: `http://publickey@127.0.0.1:${server.address().port}/1`,
    events,
    // The SDK sends soon after it captures, not before the API answers: wait for the events to land
    waitForEvents: (count, timeoutMs) => waitForItems(events, count, timeoutMs),
    close: () => server.close(),
  };
}

// `preload: false` runs only the entry file, as a start command that drops the preloads would
async function startApi(env, { preload = true } = {}) {
  const port = await freePort();
  const child = spawn(command, preload ? args : args.slice(-1), {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      JWT_SECRET: "start-command-test-secret",
      CRON_ENABLED: "false",
      PORT: String(port),
      ...env,
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const base = `http://127.0.0.1:${port}`;
  for (let tries = 0; ; tries++) {
    const live = await fetch(`${base}/health/live`).catch(() => null);
    if (live?.ok) break;
    if (tries > 100 || child.exitCode !== null) throw new Error(`API did not start:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const stopped = new Promise((resolve) => child.once("exit", resolve));
  return {
    base,
    output: () => output,
    stop: () => { child.kill("SIGTERM"); return stopped; },
  };
}

/**
 * Run a script with the start command's preloads (everything in CMD before the entry file)
 * and wait for it to exit. Resolves to { code, output }.
 */
function runPreloaded(script, env) {
  const preloads = args.slice(0, -1);
  const child = spawn(command, [...preloads, "-e", script], { cwd: ROOT, env: { PATH: process.env.PATH, ...env } });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  return new Promise((resolve) => child.once("exit", (code) => resolve({ code, output })));
}

module.exports = { startIngest, startApi, runPreloaded };
