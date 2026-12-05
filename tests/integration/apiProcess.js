/**
 * Run the API (src/server.js) in a child process, as a deploy runs it: stopping it is a real
 * SIGTERM, and a new one starts with nothing in memory, only what is in the database. For tests of
 * what a restart keeps (#37).
 */
const { spawn } = require("child_process");
const http = require("http");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");

function freePort() {
  return new Promise((resolve) => {
    const probe = http.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Start the API on a free port, with this suite's environment (setupEnv.js). Resolves once it
 * answers /health/live, to { url, output(), stop(), kill(signal) }: stop() sends SIGTERM and resolves
 * to the exit code.
 */
async function startApiProcess() {
  const port = await freePort();
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port) },
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const url = `http://127.0.0.1:${port}`;
  for (let tries = 0; ; tries++) {
    const live = await fetch(`${url}/health/live`).catch(() => null);
    if (live?.ok) break;
    if (tries > 150 || child.exitCode !== null) {
      child.kill("SIGKILL");
      throw new Error(`API did not start:\n${output}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    url,
    output: () => output,
    stop: () => {
      if (child.exitCode === null) child.kill("SIGTERM");
      return exited;
    },
    // Send `signal` as a crash (SIGKILL) or a stall (SIGSTOP, then SIGCONT) would
    kill: (signal) => child.kill(signal),
  };
}

module.exports = { startApiProcess };
