const { execFileSync } = require("child_process");
const path = require("path");
const { withTimeout } = require("../src/utils/helpers");

describe("withTimeout", () => {
  test("settles as the promise does when it settles in time", async () => {
    await expect(withTimeout(Promise.resolve("done"), 1000, "too slow")).resolves.toBe("done");
    await expect(withTimeout(Promise.reject(new Error("failed")), 1000, "too slow")).rejects.toThrow("failed");
  });

  test("rejects with the message once the time has passed", async () => {
    const never = new Promise(() => {});
    await expect(withTimeout(never, 20, "no reply within 20ms")).rejects.toThrow("no reply within 20ms");
  });

  test("keeps no process running while it waits", () => {
    const helpers = path.join(__dirname, "../src/utils/helpers");
    const started = Date.now();
    execFileSync(process.execPath, ["-e", `require(${JSON.stringify(helpers)}).withTimeout(new Promise(() => {}), 60000, "x").catch(() => {})`], { timeout: 20000, env: process.env });
    expect(Date.now() - started).toBeLessThan(15000);
  });

  test("clears its timer once the promise settles", async () => {
    jest.useFakeTimers();
    try {
      await withTimeout(Promise.resolve("done"), 60000, "too slow");
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
