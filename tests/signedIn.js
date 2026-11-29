/**
 * Sign `user` in against the mocked database: its session lookup finds a live session, so the
 * returned access token gets through requireAuth and the socket handshake.
 * `prisma` is the test file's mock of src/config/database, with a `session.findUnique` mock.
 */
const jwt = require("jsonwebtoken");
const config = require("../src/config");

function signIn(prisma, user) {
  prisma.session.findUnique.mockResolvedValue({ userId: user.id, expiresAt: new Date(Date.now() + 60000), user });
  return jwt.sign({ userId: user.id, sid: "session-1", type: "access" }, config.jwt.secret);
}

module.exports = { signIn };
