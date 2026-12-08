const prisma = require("../config/database");
const { AppError } = require("../utils/helpers");
const { audit } = require("./adminService");
const { featuredLink } = require("./cellarService");

// ═══════════════════════════════════════════════════════════════
//  RETAILER LINKS — the admin dashboard's Retailers page (cincin_backend#97)
//
//  Staff enter each retailer's link for a bottle and its bid: what the retailer pays per click, as
//  agreed with them. The highest bid is the bottle's featured seller, behind the Cellar's Buy button.
//  Every change is recorded in the audit log.
// ═══════════════════════════════════════════════════════════════

const PAGE = 25;
const LINK_FIELDS = { id: true, partner: true, url: true, price: true, currency: true, bidCents: true, createdAt: true };

/** Bottles whose name or producer has `q` in it (or whose ID is `q`), with their links and clicks. */
async function searchBottles(q) {
  const term = (q || "").trim();
  const bottles = await prisma.bottle.findMany({
    where: term
      ? { OR: [{ id: term }, { name: { contains: term, mode: "insensitive" } }, { producer: { contains: term, mode: "insensitive" } }] }
      : { affiliateLinks: { some: {} } },
    select: {
      id: true, name: true, producer: true, vintage: true, category: true, subcategory: true,
      affiliateLinks: { select: { ...LINK_FIELDS, _count: { select: { clicks: true } } }, orderBy: { createdAt: "asc" } },
    },
    orderBy: { name: "asc" },
    take: PAGE,
  });
  return bottles.map(({ affiliateLinks, ...bottle }) => {
    const featuredId = featuredLink(affiliateLinks)?.id ?? null;
    return {
      ...bottle,
      links: affiliateLinks.map(({ _count, ...link }) => ({ ...link, clicks: _count.clicks, featured: link.id === featuredId })),
    };
  });
}

function linkData({ partner, url, price, currency, bidCents }) {
  const data = {};
  if (partner !== undefined) data.partner = partner.trim();
  if (url !== undefined) data.url = url.trim();
  if (price !== undefined) data.price = price;
  if (currency !== undefined) data.currency = currency.toUpperCase();
  if (bidCents !== undefined) data.bidCents = bidCents;
  return data;
}

async function addLink(staff, bottleId, fields) {
  const bottle = await prisma.bottle.findUnique({ where: { id: bottleId }, select: { id: true } });
  if (!bottle) throw new AppError("Bottle not found", 404);
  const data = linkData(fields);
  const [link] = await prisma.$transaction(async (tx) => {
    const created = await tx.affiliateLink.create({ data: { bottleId, ...data }, select: LINK_FIELDS });
    await tx.staffAction.create(auditData(staff, "retailer_link.add", created.id, { bottleId, ...data }));
    return [created];
  });
  return link;
}

async function updateLink(staff, linkId, fields) {
  const before = await prisma.affiliateLink.findUnique({ where: { id: linkId }, select: { ...LINK_FIELDS, bottleId: true } });
  if (!before) throw new AppError("Retailer link not found", 404);
  const data = linkData(fields);
  const changed = Object.fromEntries(Object.entries(data).filter(([key, value]) => before[key] !== value)
    .map(([key, value]) => [key, { from: before[key], to: value }]));
  const [link] = await prisma.$transaction([
    prisma.affiliateLink.update({ where: { id: linkId }, data, select: LINK_FIELDS }),
    audit(staff, "retailer_link.update", { type: "retailer_link", id: linkId }, { bottleId: before.bottleId, changed }),
  ]);
  return link;
}

/** Remove a link. Its clicks are kept, for the retailer's bill: they keep their partner and bottle. */
async function removeLink(staff, linkId) {
  const link = await prisma.affiliateLink.findUnique({ where: { id: linkId }, select: { ...LINK_FIELDS, bottleId: true } });
  if (!link) throw new AppError("Retailer link not found", 404);
  await prisma.$transaction([
    prisma.affiliateLink.delete({ where: { id: linkId } }),
    audit(staff, "retailer_link.remove", { type: "retailer_link", id: linkId }, {
      bottleId: link.bottleId, partner: link.partner, url: link.url, bidCents: link.bidCents,
    }),
  ]);
  return { removed: linkId };
}

// audit() runs on the client outside a transaction; inside one, the same row is written with tx
function auditData(staff, action, targetId, details) {
  return {
    data: { actorId: staff.id, actorEmail: staff.email, action, targetType: "retailer_link", targetId, details },
  };
}

module.exports = { searchBottles, addLink, updateLink, removeLink };
