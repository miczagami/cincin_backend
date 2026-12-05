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
});
