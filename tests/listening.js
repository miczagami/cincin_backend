/**
 * Serve an Express app on a free local port for the duration of a test file: listens before the
 * first test and closes after the last. Read `base` (e.g. "http://127.0.0.1:53211") in a test.
 */
function listenDuringTests(app) {
  const served = { base: null };
  let server;
  beforeAll((done) => {
    server = app.listen(0, () => {
      served.base = `http://127.0.0.1:${server.address().port}`;
      done();
    });
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return served;
}

module.exports = { listenDuringTests };
