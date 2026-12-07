const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcryptjs");
const { appLink } = require("../src/services/appLinks");

const prisma = new PrismaClient();

async function main() {
  console.log("🌱 Seeding CinCin database (Phase 3)...");

  // ─── Test Users ───
  const password = await bcrypt.hash("TestPass1", 12);

  const host = await prisma.user.upsert({
    where: { email: "host@test.com" },
    update: {},
    create: {
      email: "host@test.com",
      passwordHash: password,
      displayName: "Test Host",
      ageVerified: true,
      ageVerifiedAt: new Date(),
      ageVerifyMethod: "SELF_DECLARED",
      emailVerified: true,
      emailVerifiedAt: new Date(),
      subscriptionTier: "PRO",
    },
  });

  const player2 = await prisma.user.upsert({
    where: { email: "player2@test.com" },
    update: {},
    create: {
      email: "player2@test.com",
      passwordHash: password,
      displayName: "Player Two",
      ageVerified: true,
      ageVerifiedAt: new Date(),
      ageVerifyMethod: "SELF_DECLARED",
      emailVerified: true,
      emailVerifiedAt: new Date(),
    },
  });

  const player3 = await prisma.user.upsert({
    where: { email: "player3@test.com" },
    update: {},
    create: {
      email: "player3@test.com",
      passwordHash: password,
      displayName: "Player Three",
      ageVerified: true,
      ageVerifiedAt: new Date(),
      ageVerifyMethod: "SELF_DECLARED",
      emailVerified: true,
      emailVerifiedAt: new Date(),
      subscriptionTier: "PRO",
    },
  });

  // Phase 3: Additional test user for multi-device testing
  const player4 = await prisma.user.upsert({
    where: { email: "player4@test.com" },
    update: {},
    create: {
      email: "player4@test.com",
      passwordHash: password,
      displayName: "Player Four",
      ageVerified: true,
      ageVerifiedAt: new Date(),
      ageVerifyMethod: "SELF_DECLARED",
      emailVerified: true,
      emailVerifiedAt: new Date(),
    },
  });

  console.log("  ✅ Test users created (4 users)");

  // ─── Bottles (same as Phase 2 + 1 more) ───
  const bottles = [
    {
      name: "Penfolds Bin 389 Cabernet Shiraz",
      producer: "Penfolds",
      vintage: "2021",
      region: "South Australia",
      country: "Australia",
      category: "WINE",
      subcategory: "Cabernet Shiraz",
      varietal: "Cabernet Sauvignon / Shiraz",
      notes: [
        { note: "Rainier cherry", genericNote: "cherry", sourceTier: "PRODUCER" },
        { note: "French oak", genericNote: "oak", sourceTier: "PRODUCER" },
        { note: "dark chocolate", genericNote: "chocolate", sourceTier: "PRODUCER" },
        { note: "vanilla", genericNote: "vanilla", sourceTier: "CRITIC" },
        { note: "tobacco", genericNote: "tobacco", sourceTier: "CRITIC" },
        { note: "blackberry", genericNote: "blackberry", sourceTier: "AI_SYNTHESISED" },
        { note: "cedar", genericNote: "cedar", sourceTier: "AI_SYNTHESISED" },
        { note: "plum", genericNote: "plum", sourceTier: "AI_SYNTHESISED" },
      ],
    },
    {
      name: "Cloudy Bay Sauvignon Blanc",
      producer: "Cloudy Bay",
      vintage: "2023",
      region: "Marlborough",
      country: "New Zealand",
      category: "WINE",
      subcategory: "Sauvignon Blanc",
      varietal: "Sauvignon Blanc",
      notes: [
        { note: "passionfruit", genericNote: "tropical fruit", sourceTier: "PRODUCER" },
        { note: "grapefruit", genericNote: "citrus", sourceTier: "PRODUCER" },
        { note: "cut grass", genericNote: "green", sourceTier: "CRITIC" },
        { note: "gooseberry", genericNote: "berry", sourceTier: "CRITIC" },
        { note: "lemongrass", genericNote: "herb", sourceTier: "AI_SYNTHESISED" },
        { note: "white peach", genericNote: "peach", sourceTier: "AI_SYNTHESISED" },
      ],
    },
    {
      name: "Stone & Wood Pacific Ale",
      producer: "Stone & Wood",
      vintage: null,
      region: "Byron Bay",
      country: "Australia",
      category: "BEER",
      subcategory: "Pale Ale",
      notes: [
        { note: "Galaxy hops", genericNote: "hops", sourceTier: "PRODUCER" },
        { note: "passionfruit", genericNote: "tropical fruit", sourceTier: "PRODUCER" },
        { note: "citrus peel", genericNote: "citrus", sourceTier: "CRITIC" },
        { note: "biscuit malt", genericNote: "malt", sourceTier: "CRITIC" },
        { note: "mango", genericNote: "tropical fruit", sourceTier: "AI_SYNTHESISED" },
        { note: "pine resin", genericNote: "resin", sourceTier: "AI_SYNTHESISED" },
      ],
    },
    {
      name: "Archie Rose White Rye",
      producer: "Archie Rose",
      vintage: null,
      region: "Sydney",
      country: "Australia",
      category: "SPIRITS",
      subcategory: "Whisky",
      notes: [
        { note: "rye spice", genericNote: "spice", sourceTier: "PRODUCER" },
        { note: "honey", genericNote: "honey", sourceTier: "PRODUCER" },
        { note: "vanilla cream", genericNote: "vanilla", sourceTier: "CRITIC" },
        { note: "white pepper", genericNote: "pepper", sourceTier: "CRITIC" },
        { note: "butterscotch", genericNote: "caramel", sourceTier: "AI_SYNTHESISED" },
        { note: "dried apricot", genericNote: "stone fruit", sourceTier: "AI_SYNTHESISED" },
        { note: "clove", genericNote: "spice", sourceTier: "AI_SYNTHESISED" },
      ],
    },
    {
      name: "Tyrrell's Vat 1 Semillon",
      producer: "Tyrrell's",
      vintage: "2018",
      region: "Hunter Valley",
      country: "Australia",
      category: "WINE",
      subcategory: "Semillon",
      varietal: "Semillon",
      notes: [
        { note: "lemon curd", genericNote: "citrus", sourceTier: "PRODUCER" },
        { note: "beeswax", genericNote: "wax", sourceTier: "PRODUCER" },
        { note: "toast", genericNote: "toast", sourceTier: "CRITIC" },
        { note: "lanolin", genericNote: "wool", sourceTier: "CRITIC" },
        { note: "dried herb", genericNote: "herb", sourceTier: "AI_SYNTHESISED" },
        { note: "almond", genericNote: "nut", sourceTier: "AI_SYNTHESISED" },
        { note: "white peach", genericNote: "peach", sourceTier: "AI_SYNTHESISED" },
      ],
    },
    {
      name: "Henschke Hill of Grace",
      producer: "Henschke",
      vintage: "2018",
      region: "Eden Valley",
      country: "Australia",
      category: "WINE",
      subcategory: "Shiraz",
      varietal: "Shiraz",
      notes: [
        { note: "Morello cherry", genericNote: "cherry", sourceTier: "PRODUCER" },
        { note: "sage", genericNote: "herb", sourceTier: "PRODUCER" },
        { note: "smoked meat", genericNote: "smoke", sourceTier: "CRITIC" },
        { note: "graphite", genericNote: "mineral", sourceTier: "CRITIC" },
        { note: "five spice", genericNote: "spice", sourceTier: "AI_SYNTHESISED" },
        { note: "violets", genericNote: "floral", sourceTier: "AI_SYNTHESISED" },
        { note: "black olive", genericNote: "olive", sourceTier: "AI_SYNTHESISED" },
        { note: "liquorice", genericNote: "liquorice", sourceTier: "AI_SYNTHESISED" },
        { note: "iron", genericNote: "mineral", sourceTier: "AI_SYNTHESISED" },
      ],
    },
    {
      name: "Balter XPA",
      producer: "Balter",
      vintage: null,
      region: "Gold Coast",
      country: "Australia",
      category: "BEER",
      subcategory: "XPA",
      notes: [
        { note: "tropical hops", genericNote: "hops", sourceTier: "PRODUCER" },
        { note: "pineapple", genericNote: "tropical fruit", sourceTier: "PRODUCER" },
        { note: "grapefruit rind", genericNote: "citrus", sourceTier: "CRITIC" },
        { note: "pale malt", genericNote: "malt", sourceTier: "CRITIC" },
        { note: "guava", genericNote: "tropical fruit", sourceTier: "AI_SYNTHESISED" },
        { note: "lychee", genericNote: "tropical fruit", sourceTier: "AI_SYNTHESISED" },
      ],
    },
    // Phase 3: Additional bottle for Cellar Club testing
    {
      name: "Torbreck RunRig",
      producer: "Torbreck",
      vintage: "2019",
      region: "Barossa Valley",
      country: "Australia",
      category: "WINE",
      subcategory: "Shiraz Viognier",
      varietal: "Shiraz / Viognier",
      notes: [
        { note: "blackberry compote", genericNote: "blackberry", sourceTier: "PRODUCER" },
        { note: "star anise", genericNote: "spice", sourceTier: "PRODUCER" },
        { note: "dark plum", genericNote: "plum", sourceTier: "CRITIC" },
        { note: "smoked paprika", genericNote: "smoke", sourceTier: "CRITIC" },
        { note: "violets", genericNote: "floral", sourceTier: "AI_SYNTHESISED" },
        { note: "licorice root", genericNote: "liquorice", sourceTier: "AI_SYNTHESISED" },
        { note: "espresso", genericNote: "coffee", sourceTier: "AI_SYNTHESISED" },
        { note: "new leather", genericNote: "leather", sourceTier: "AI_SYNTHESISED" },
      ],
    },
  ];

  for (const bottleData of bottles) {
    const { notes, ...bottle } = bottleData;
    const created = await prisma.bottle.upsert({
      where: { id: `seed-${bottle.name.toLowerCase().replace(/[^a-z0-9]/g, "-")}` },
      update: {},
      create: {
        id: `seed-${bottle.name.toLowerCase().replace(/[^a-z0-9]/g, "-")}`,
        ...bottle,
        tastingNotes: { create: notes },
      },
    });
  }

  console.log(`  ✅ ${bottles.length} bottles with tasting notes created`);

  // ─── Flavour taxonomy ───
  // Not seeded: the per-drink flavour trees (Priority 10, prisma/taxonomy/trees.js) are loaded by the
  // migrations, so every database, production's included, has the same ones.
  console.log(`  ✅ Flavour taxonomy: ${await prisma.flavourNode.count()} nodes, from the migrations`);

  // Each seeded note on its drink's tree (Priority 11), as notes the app writes are
  const { buildWheelTree, indexTree, nodeForNote } = require("../src/services/taxonomyService");
  let linked = 0;
  for (const drink of ["WINE", "BEER", "SPIRITS", "SAKE"]) {
    const nodes = await prisma.flavourNode.findMany({
      where: { approved: true, drinkTypes: { has: drink } },
      select: { id: true, name: true, parentId: true, level: true, sortOrder: true, colour: true, aliases: true },
    });
    const index = indexTree(buildWheelTree(nodes, drink), new Map(nodes.map((n) => [n.id, n.aliases])));
    const unlinked = await prisma.tastingNote.findMany({ where: { flavourNodeId: null, bottle: { category: drink } } });
    for (const note of unlinked) {
      const flavourNodeId = nodeForNote(note, index);
      if (!flavourNodeId) continue;
      await prisma.tastingNote.update({ where: { id: note.id }, data: { flavourNodeId } });
      linked++;
    }
  }
  console.log(`  ✅ ${linked} tasting notes put on their drink's flavour tree`);

  // ─── Phase 3: Cellar Club test data ───
  // Create a test club with a season
  const existingClub = await prisma.cellarClub.findFirst({ where: { adminId: host.id } });
  if (!existingClub) {
    const club = await prisma.cellarClub.create({
      data: {
        adminId: host.id,
        name: "Friday Night Vino",
        memberCap: 10,
        inviteCode: "FNV001",
        inviteLink: appLink("clubJoin", { inviteCode: "FNV001" }),
        members: {
          createMany: {
            data: [
              { userId: host.id, role: "ADMIN" },
              { userId: player2.id, role: "MEMBER" },
              { userId: player3.id, role: "MEMBER" },
            ],
          },
        },
        seasons: {
          create: {
            name: "Season 1",
            seasonType: "FIXED_LENGTH",
            startDate: new Date(),
            lengthDays: 90,
            status: "ACTIVE",
          },
        },
        activities: {
          createMany: {
            data: [
              { type: "SEASON_STARTED", actorId: host.id, data: { seasonName: "Season 1" } },
              { type: "MEMBER_JOINED", actorId: player2.id, data: { displayName: "Player Two" } },
              { type: "MEMBER_JOINED", actorId: player3.id, data: { displayName: "Player Three" } },
            ],
          },
        },
      },
    });
    console.log("  ✅ Test Cellar Club created: Friday Night Vino");
  }

  console.log("\n🎉 Phase 3 seeding complete!");
}

main()
  .catch((e) => {
    console.error("Seeding failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
