/**
 * When the notification service can't deliver a club notification, the club service still
 * leaves it in the player's notification list, with the app path its push would open, so a
 * tap there opens the same screen (miczagami/cincin_frontend#49).
 */
jest.mock("../src/services/notificationService", () => ({
  createNotification: jest.fn(async () => { throw new Error("push provider down"); }),
}));
jest.mock("../src/config/database", () => ({
  user: { findUnique: jest.fn(async () => ({ id: "u2", displayName: "Sam", emailVerified: true, subscriptionTier: "PRO" })) },
  cellarClub: { findUnique: jest.fn(async () => ({ id: "club-1", name: "Friday Night Vino", adminId: "admin-1", members: [] })) },
  cellarMember: { findUnique: jest.fn(async () => null), create: jest.fn(async () => ({ id: "m1" })) },
  clubActivity: { create: jest.fn(async () => ({})) },
  notification: { create: jest.fn(async () => ({ id: "n1" })) },
}));

const prisma = require("../src/config/database");
const cellarClubService = require("../src/services/cellarClubService");

beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

test("a new-member notice kept in the app without the notification service opens the club", async () => {
  await cellarClubService.joinClub("u2", "FNV001");

  expect(prisma.notification.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ userId: "admin-1", type: "club_member_joined", data: { clubId: "club-1", appPath: "/clubs/club-1" } }),
  });
});
