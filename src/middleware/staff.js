/**
 * Staff access to the admin dashboard's API (/api/admin). Staff sign in as any player does; their
 * account's staffRole (granted with scripts/set-staff-role.js) says what they may do there.
 */
const prisma = require("../config/database");
const { authenticateRequest } = require("./auth");

// What each role may do: an ADMIN may do everything SUPPORT may
const RANK = { SUPPORT: 1, ADMIN: 2 };

/**
 * Require a signed-in staff member with at least `role` (SUPPORT or ADMIN). Answers 401 without a
 * valid sign-in, and 403 for a player who isn't staff, or whose role is too low. The role is read
 * fresh on every request, so taking it away takes effect at once. Attaches req.staff:
 * { id, email, role }.
 */
function requireStaff(role = "SUPPORT") {
  return async (req, res, next) => {
    try {
      const user = await authenticateRequest(req, res);
      if (!user) return;
      const { staffRole, email } = await prisma.user.findUnique({
        where: { id: user.id },
        select: { staffRole: true, email: true },
      });
      if (!staffRole) return res.status(403).json({ error: "Staff access required" });
      if (RANK[staffRole] < RANK[role]) {
        return res.status(403).json({ error: `Only ${role.toLowerCase()} staff can do this` });
      }
      req.staff = { id: user.id, email, role: staffRole };
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { requireStaff, RANK };
