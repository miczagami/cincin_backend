/**
 * The reminders a club's members get as its season nears its end. They inform: they don't urge anyone to play.
 */
const { startServer, client, createUser, prisma } = require("./helpers");
const { sendSeasonEndingReminders } = require("../../src/jobs/cronScheduler");

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

let server;
let api;

beforeAll(async () => {
  server = await startServer();
  api = client(server.url);
});
afterAll(() => server.close());

/** A club whose season ends after `endsIn` ms, and a member's token. */
async function clubEndingIn(name, endsIn) {
  const admin = await createUser();
  const adminToken = await api.login(admin.email);
  const created = await api.post("/clubs", { name, seasonType: "ROLLING" }, { token: adminToken });
  const detail = await api.get(`/clubs/${created.body.id}`, { token: adminToken });
  await prisma.season.update({ where: { id: detail.body.activeSeason.id }, data: { endDate: new Date(Date.now() + endsIn) } });
  return adminToken;
}

async function seasonReminder(token) {
  const { body } = await api.get("/notifications", { token });
  return body.notifications.filter((n) => n.type === "season_ending").map(({ title, body }) => ({ title, body }));
}

test("the day before a season ends, members are told the standings lock tomorrow", async () => {
  const token = await clubEndingIn("Tuesday Tasters", DAY + 10 * 60 * 1000);

  await sendSeasonEndingReminders();

  expect(await seasonReminder(token)).toEqual([
    { title: "Tuesday Tasters season wraps up tomorrow", body: "Standings lock tomorrow. See where you finish." },
  ]);
});

test("a week before a season ends, members are told one week is left", async () => {
  const token = await clubEndingIn("Thursday Club", 7 * DAY + 10 * 60 * 1000);

  await sendSeasonEndingReminders();

  expect(await seasonReminder(token)).toEqual([
    { title: "Thursday Club season wraps up in a week", body: "One week left in Thursday Club's season. Check the standings." },
  ]);
});
