/**
 * Give an account staff access to the admin dashboard, change its role, or take it away
 * (documentation/ADMIN-DASHBOARD.md). Run in the API's container, as the other support scripts are:
 *
 *   node scripts/set-staff-role.js <email or user ID> <support|admin|none>
 *
 * The account must be an open one that signs in with a password: the dashboard has no Google or
 * Apple sign-in. Exits 1, saying why, when it changes nothing.
 */
const prisma = require("../src/config/database");

const ROLES = { support: "SUPPORT", admin: "ADMIN", none: null };

async function setStaffRole(who, roleName) {
  if (!who || !(roleName in ROLES)) {
    throw new Error("Usage: node scripts/set-staff-role.js <email or user ID> <support|admin|none>");
  }
  const role = ROLES[roleName];
  const matches = await prisma.user.findMany({
    where: { OR: [{ id: who }, { email: { equals: who, mode: "insensitive" } }] },
    select: { id: true, email: true, staffRole: true, deletedAt: true, passwordHash: true },
  });
  if (matches.length === 0) throw new Error(`No account has the email or user ID ${who}.`);
  if (matches.length > 1) throw new Error(`${matches.length} accounts match that email. Give the user ID instead.`);
  const [user] = matches;
  if (role && user.deletedAt) throw new Error(`Account ${user.id} is deleted.`);
  if (role && !user.passwordHash) {
    throw new Error(`Account ${user.id} signs in with Google or Apple only. The dashboard needs a password: have them set one ("Forgot password" in the app) first.`);
  }

  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { staffRole: role } }),
    prisma.staffAction.create({
      data: {
        actorId: null,
        actorEmail: "scripts/set-staff-role.js",
        action: "staff.set_role",
        targetType: "user",
        targetId: user.id,
        details: { previous: user.staffRole, role },
      },
    }),
    // Taking access away signs them out everywhere, so a dashboard left open stops working at once
    ...(role ? [] : [prisma.session.deleteMany({ where: { userId: user.id } })]),
  ]);
  return { id: user.id, email: user.email, previous: user.staffRole, role };
}

async function main([who, roleName]) {
  try {
    const { id, email, previous, role } = await setStaffRole(who?.trim(), roleName?.toLowerCase());
    console.log(role
      ? `${email} (${id}) is now ${role} staff${previous ? ` (was ${previous})` : ""}.`
      : `${email} (${id}) no longer has staff access${previous ? ` (was ${previous})` : ""}, and is signed out everywhere.`);
    return 0;
  } catch (err) {
    console.error(err.message);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .finally(() => prisma.$disconnect());
}

module.exports = { setStaffRole };
