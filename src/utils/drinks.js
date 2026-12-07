/**
 * The drinks a bottle can be (Prisma's DrinkCategory). Sake joined in Priority 10. Every list of
 * drinks the API checks against comes from here, so a new one is added in one place (and the schema).
 */
const DRINK_CATEGORIES = ["WINE", "BEER", "SPIRITS", "SAKE", "OTHER"];

module.exports = { DRINK_CATEGORIES };
