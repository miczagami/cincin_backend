const prisma = require("../config/database");
const config = require("../config");
const { checkScanLimit, getConfidenceLevel, getNoteCountRange, AppError } = require("../utils/helpers");
const aiClient = require("./aiClient");
const { getSetting } = require("./settingsService");
const { findBottleImage } = require("./bottleImageService");
const storageService = require("./storageService");
const taxonomyService = require("./taxonomyService");
const { DRINK_CATEGORIES } = require("../utils/drinks");

// ═══════════════════════════════════════════════════════════════
//  AI PIPELINE v1 — Label Recognition & Tasting Note Sourcing
//  Timeline ref: Phase 1, Weeks 1–4
//  Spec ref: Sections 2.1–2.6
// ═══════════════════════════════════════════════════════════════

/**
 * Process a camera label scan (Section 2.1.1).
 * Sends image to cloud vision API, identifies bottle, returns
 * confidence scoring and matched bottle data.
 */
async function scanLabel(userId, { imageBase64, mimeType = "image/jpeg" }) {
  // 1. Enforce scan limits for free-tier users (Section 8.1)
  await enforceScanLimit(userId);

  // 2. Send to vision AI for label recognition (Section 2.2)
  const visionResult = await callVisionAPI(imageBase64, mimeType);

  // 3. Match against the bottle catalogue, and find a bottle it doesn't have on the web
  const matchResult = await identifyBottle(visionResult);

  // 4. Record the scan
  const scan = await prisma.bottleScan.create({
    data: {
      userId,
      bottleId: matchResult.bottle?.id || null,
      confidence: matchResult.confidence,
      inputMethod: "CAMERA",
      aiResponse: visionResult,
    },
  });

  // 4a. Keep the photo, so the player and staff can check the scan against the bottle found
  const photo = await keepScanPhoto(userId, scan.id, imageBase64, mimeType);

  // 5. Increment scan counter for free users
  await incrementScanCount(userId);

  // 6. If matched, fetch tasting notes
  let tastingNotes = [];
  let noteRange = null;
  if (matchResult.bottle) {
    tastingNotes = await getTastingNotes(matchResult.bottle.id);
    noteRange = getNoteCountRange(tastingNotes.length);
  }

  return {
    scanId: scan.id,
    photoUrl: photo,
    confidence: matchResult.confidence,
    confidenceLevel: getConfidenceLevel(matchResult.confidence),
    bottle: matchResult.bottle,
    alternatives: matchResult.alternatives,
    noteRange, // ±2 range, never exact count (Section 2.5)
    // NEVER include tasting note content — reveal-proof (Section 2.6)
  };
}

/**
 * Process a barcode scan (Section 2.1.2).
 */
async function scanBarcode(userId, { barcode }) {
  await enforceScanLimit(userId);

  const bottle = await prisma.bottle.findUnique({
    where: { barcode },
    select: bottleSelectFields(),
  });

  const confidence = bottle ? 1.0 : 0.0;

  const scan = await prisma.bottleScan.create({
    data: {
      userId,
      bottleId: bottle?.id || null,
      confidence,
      inputMethod: "BARCODE",
      aiResponse: { barcode, matched: !!bottle },
    },
  });

  await incrementScanCount(userId);

  let noteRange = null;
  if (bottle) {
    const noteCount = await prisma.tastingNote.count({ where: { bottleId: bottle.id } });
    noteRange = getNoteCountRange(noteCount);
  }

  return {
    scanId: scan.id,
    confidence,
    confidenceLevel: bottle ? "HIGH" : "NONE",
    bottle,
    alternatives: [],
    noteRange,
  };
}

/**
 * Manual text search with autocomplete (Section 2.1.3).
 * This is the fallback when camera/barcode fails.
 */
async function searchBottles(query, { limit = 10, category = null } = {}) {
  if (!query || query.trim().length < 2) {
    return [];
  }

  const where = {
    OR: [
      { name: { contains: query, mode: "insensitive" } },
      { producer: { contains: query, mode: "insensitive" } },
      { region: { contains: query, mode: "insensitive" } },
    ],
  };

  if (category) {
    where.category = category;
  }

  const bottles = await prisma.bottle.findMany({
    where,
    select: bottleSelectFields(),
    take: limit,
    orderBy: { name: "asc" },
  });

  return bottles;
}

/**
 * Keep a scan's photo in storage and note where on the scan. Returns a link to it, or null when
 * photos aren't kept. A failed upload is logged and doesn't fail the scan.
 */
async function keepScanPhoto(userId, scanId, imageBase64, mimeType) {
  if (!storageService.isEnabled()) return null;
  try {
    const key = await storageService.saveScanPhoto({ userId, scanId, imageBase64, mimeType });
    await prisma.bottleScan.update({ where: { id: scanId }, data: { rawImageUrl: key } });
    return await storageService.scanPhotoUrl(key);
  } catch (err) {
    console.error(`[Scan] Photo of scan ${scanId} not kept:`, err.message);
    return null;
  }
}

/**
 * Find bottles matching a manual search on the web, when the catalogue has none that fit
 * (Section 2.1.3). Each one found is saved to the catalogue, so later searches find it
 * there. A web lookup is paid for, so it counts as a scan against the monthly allowance.
 */
async function lookUpBottles(userId, query) {
  await enforceScanLimit(userId);

  const found = await findBottlesOnline(
    `Find the products a player means by this search: "${query.trim()}". ` +
    `Return up to ${config.scan.lookupResults} products, the closest match first.`,
    config.scan.lookupResults
  );
  const bottles = [];
  for (const details of found) bottles.push(await saveBottle(details));

  await prisma.bottleScan.create({
    data: {
      userId,
      bottleId: bottles[0]?.id || null,
      confidence: bottles.length ? 1.0 : 0.0,
      inputMethod: "MANUAL_SEARCH",
      aiResponse: { query, found: bottles.map((b) => b.id) },
    },
  });
  await incrementScanCount(userId);

  return bottles;
}

/**
 * Confirm a bottle selection from scan or search (Section 2.6).
 * Returns the confirmation screen data without exposing tasting notes.
 */
async function confirmBottle(userId, bottleId) {
  const bottle = await prisma.bottle.findUnique({
    where: { id: bottleId },
    select: {
      ...bottleSelectFields(),
      description: true,
    },
  });

  if (!bottle) throw new AppError("Bottle not found", 404);

  const noteCount = await prisma.tastingNote.count({ where: { bottleId } });
  const noteRange = getNoteCountRange(noteCount);

  return {
    bottle,
    noteRange,
    // Tasting notes are SEALED — never sent to client until game ends
  };
}

// ═══════════════════════════════════════════════════════════════
//  TASTING NOTE SOURCING ENGINE
//  Spec ref: Section 2.3
//  Priority: Producer > Critic > AI-Synthesised
// ═══════════════════════════════════════════════════════════════

/**
 * Get tasting notes for a bottle, ordered by source tier priority.
 * Used internally by the game engine — never exposed to players mid-game.
 */
async function getTastingNotes(bottleId) {
  return prisma.tastingNote.findMany({
    where: { bottleId },
    orderBy: [
      // Priority: PRODUCER first, then CRITIC, then AI_SYNTHESISED
      { sourceTier: "asc" },
      { note: "asc" },
    ],
  });
}

/**
 * Source tasting notes for a bottle from all tiers.
 * This is the ingestion pipeline that populates notes from external sources.
 *
 * In production, this would:
 * 1. Check for existing producer notes in our database
 * 2. Query critic APIs/databases (Halliday, Wine Spectator, RateBeer)
 * 3. Use LLM to synthesise notes from aggregated web sources
 * 4. Deduplicate and merge, keeping highest-tier source tag
 *
 * For Phase 1 v1, this handles:
 * - Looking up existing notes in our database
 * - Calling the LLM for AI-synthesised notes if coverage is thin
 * - Deduplication with highest-tier retention
 */
const SYNTHESIS_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Record an AI note-writing attempt on the bottle, unless one was made in the last day.
 * A single conditional update, so of several parallel requests only one wins.
 * @returns {Promise<boolean>} true when this request may call the AI
 */
async function claimSynthesisAttempt(bottleId) {
  const now = new Date();
  const { count } = await prisma.bottle.updateMany({
    where: {
      id: bottleId,
      OR: [
        { notesSynthesisedAt: null },
        { notesSynthesisedAt: { lt: new Date(now.getTime() - SYNTHESIS_RETRY_AFTER_MS) } },
      ],
    },
    data: { notesSynthesisedAt: now },
  });
  return count === 1;
}

async function sourceTastingNotes(bottleId) {
  const bottle = await prisma.bottle.findUnique({
    where: { id: bottleId },
    include: { tastingNotes: true },
  });

  if (!bottle) throw new AppError("Bottle not found", 404);

  // Check existing coverage
  const existingNotes = bottle.tastingNotes;
  const aiCount = existingNotes.filter(n => n.sourceTier === "AI_SYNTHESISED").length;

  // If we have fewer than 3 notes total, try to synthesise more. Players trigger this
  // route and each AI call is paid for, so a bottle gets one attempt per day at most,
  // claimed atomically before the call (failed, empty and parallel attempts included).
  if (existingNotes.length < 3 && aiCount === 0 && await claimSynthesisAttempt(bottleId)) {
    const index = await flavourIndex(bottle.category);
    const synthesised = await synthesiseNotes(bottle, flavourNames(index));
    if (synthesised.length > 0) {
      await upsertNotes(bottleId, synthesised, "AI_SYNTHESISED", { index });
    }
  }

  const allNotes = await prisma.tastingNote.findMany({
    where: { bottleId },
    orderBy: { sourceTier: "asc" },
  });

  // Counts only: the notes are the game's answers, and players call this route
  return {
    bottleId,
    totalNotes: allNotes.length,
    // The range players see, now that the notes are written (null while there are none)
    noteRange: getNoteCountRange(allNotes.length),
    byTier: {
      producer: allNotes.filter(n => n.sourceTier === "PRODUCER").length,
      critic: allNotes.filter(n => n.sourceTier === "CRITIC").length,
      aiSynthesised: allNotes.filter(n => n.sourceTier === "AI_SYNTHESISED").length,
    },
  };
}

/**
 * AI-synthesise tasting notes for a bottle using an LLM.
 * Uses the bottle's metadata to generate plausible notes.
 *
 * In production, this calls Claude with the bottle's
 * category, subcategory, region, and producer to generate typical
 * tasting notes. These are tagged as AI_SYNTHESISED.
 */
async function synthesiseNotes(bottle, flavourWords = []) {
  try {
    const prompt = buildSynthesisPrompt(bottle, flavourWords);
    const response = await callLLM(prompt);
    return parseSynthesisResponse(response, bottle);
  } catch (err) {
    console.error(`[AI] Failed to synthesise notes for ${bottle.name}:`, err.message);
    return [];
  }
}

/**
 * The bottle's drink's flavour tree, indexed (taxonomyService.taxonomyIndex), to put notes on it; null
 * for a drink with none, or when it can't be read (the notes are written without nodes).
 */
async function flavourIndex(drink) {
  if (!taxonomyService.WHEEL_DRINKS.includes(drink)) return null;
  try {
    return await taxonomyService.taxonomyIndex(drink);
  } catch (err) {
    console.error("[notes] flavour tree not read:", err.message);
    return null;
  }
}

/** The names of a tree's clusters and descriptors (an index's), lowercased, for the AI to pick from. */
function flavourNames(index) {
  if (!index) return [];
  return [...index.byId.values()].map(({ node }) => node.name.toLowerCase());
}

/**
 * Build the LLM prompt for tasting note synthesis (Section 2.3). With `flavourWords` (the drink's
 * flavour tree's names), each note's generic name is asked for from them, so the note lands on the
 * tree (Priority 11).
 */
function buildSynthesisPrompt(bottle, flavourWords = []) {
  const categoryDesc = {
    WINE: `${bottle.subcategory || "wine"} from ${bottle.region || "unknown region"}`,
    BEER: `${bottle.subcategory || "beer"} style`,
    SPIRITS: `${bottle.subcategory || "spirit"}`,
    SAKE: `${bottle.subcategory || "sake"}${bottle.region ? ` from ${bottle.region}` : ""}`,
    OTHER: `${bottle.subcategory || "beverage"}`,
  };

  return {
    system: `You are a professional sommelier and tasting expert. Generate tasting notes for beverages.
Always respond with ONLY a JSON array of objects with "note" (the specific tasting note) and "generic" (the parent category, or null if the note is already a top-level category).
Generate 5-8 notes that are characteristic of this style. Be specific where possible (e.g. "Morello cherry" not just "cherry").${flavourWords.length > 0 ? `
For "generic", use the one of these flavour names the note is or belongs to, where one fits: ${flavourWords.join(", ")}.` : ""}
Do not include any other text, markdown, or explanation.`,
    user: `Generate tasting notes for: ${bottle.name}${bottle.vintage ? ` (${bottle.vintage})` : ""}
Producer: ${bottle.producer || "Unknown"}
Category: ${categoryDesc[bottle.category] || bottle.category}
Country: ${bottle.country || "Unknown"}

Return a JSON array of tasting note objects.`,
  };
}

/**
 * Parse the LLM response into structured tasting notes.
 */
function parseSynthesisResponse(response, bottle) {
  try {
    // Strip any markdown code fences
    const clean = response.replace(/```json\s*|```\s*/g, "").trim();
    const notes = JSON.parse(clean);

    if (!Array.isArray(notes)) return [];

    return notes
      .filter(n => n && typeof n.note === "string" && n.note.length > 0)
      .map(n => ({
        note: n.note.trim(),
        genericNote: n.generic?.trim() || null,
      }));
  } catch (err) {
    console.error(`[AI] Failed to parse synthesis response for ${bottle.name}:`, err.message);
    return [];
  }
}

/**
 * Upsert notes into the database with deduplication (Section 2.3).
 * If a note already exists at a higher tier, it is NOT overwritten.
 * Each note written is put on the bottle's drink's flavour tree (flavourNodeId, Priority 11): the node
 * its name names, else the one its generic name names. `index` is the tree (flavourIndex's); without
 * it, the bottle's is read.
 */
async function upsertNotes(bottleId, notes, sourceTier, { index } = {}) {
  const tierPriority = { PRODUCER: 0, CRITIC: 1, AI_SYNTHESISED: 2 };
  let added = 0;
  if (index === undefined) {
    const bottle = await prisma.bottle.findUnique({ where: { id: bottleId }, select: { category: true } });
    index = await flavourIndex(bottle?.category);
  }
  const nodeOf = (note) => (index ? taxonomyService.nodeForNote(note, index) : null);

  for (const n of notes) {
    const existing = await prisma.tastingNote.findUnique({
      where: { bottleId_note: { bottleId, note: n.note } },
    });

    if (existing) {
      // Only overwrite if new tier is higher priority
      if (tierPriority[sourceTier] < tierPriority[existing.sourceTier]) {
        const genericNote = n.genericNote || existing.genericNote;
        await prisma.tastingNote.update({
          where: { id: existing.id },
          data: {
            sourceTier,
            genericNote,
            flavourNodeId: nodeOf({ note: existing.note, genericNote }) || existing.flavourNodeId || null,
          },
        });
        added++;
      }
      // Otherwise keep existing higher-tier tag
    } else {
      await prisma.tastingNote.create({
        data: {
          bottleId,
          note: n.note,
          genericNote: n.genericNote,
          sourceTier,
          flavourNodeId: nodeOf(n),
        },
      });
      added++;
    }
  }

  return added;
}

// ═══════════════════════════════════════════════════════════════
//  FLAVOUR TAXONOMY QUERIES
//  Spec ref: Section 2.4
// ═══════════════════════════════════════════════════════════════

/**
 * The flavour taxonomy for a drink type, as its origin groups, each with its clusters and their
 * descriptors ({ id, name, level, colour, children }), with only the nodes `mode` (a taste level)
 * sees. With no drink type, every drink's.
 */
async function getFlavourTaxonomy(drinkType = null, { mode = null } = {}) {
  const drinks = drinkType ? [drinkType] : taxonomyService.WHEEL_DRINKS;
  const trees = await Promise.all(drinks.map((drink) => taxonomyService.getWheelTree(drink, mode)));
  return trees.flatMap((tree) => tree.children);
}

/**
 * Autocomplete for the guess box: flavour groups and specific notes of a drink's tree that hold the
 * query, at a taste level (taxonomyService.searchNodes).
 */
async function searchFlavours(query, { limit = 10, drinkType = null, mode = null } = {}) {
  return taxonomyService.searchNodes(query, { drink: drinkType, mode, limit });
}

// ═══════════════════════════════════════════════════════════════
//  VISION AI & LLM INTEGRATION LAYER
//  These are the external API call wrappers. Every call goes
//  through the shared Claude client (services/aiClient.js).
// ═══════════════════════════════════════════════════════════════

/**
 * Analyse a bottle label image with Claude (the only AI provider).
 * Returns extracted text, product identification, and confidence.
 */
async function callVisionAPI(imageBase64, mimeType) {
  let result;
  try {
    result = await aiClient.createMessage("vision", {
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: mimeType, data: imageBase64 },
        },
        {
          type: "text",
          text: `Analyse this bottle label image. Return ONLY a JSON object with:
{
  "brand": "producer/brand name",
  "product": "full product name",
  "vintage": year or null,
  "region": "region of origin",
  "country": "country",
  "category": "WINE" or "BEER" or "SPIRITS" or "SAKE" or "OTHER",
  "subcategory": "e.g. Shiraz, Pale Ale, Single Malt",
  "confidence": 0.0 to 1.0
}
If you cannot identify the bottle, set confidence to 0. Do not include markdown.`,
        },
      ],
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(`Anthropic API error: ${err.status || err.message}`, 502);
  }

  return {
    provider: "anthropic",
    model: result.model,
    rawResponse: result.text,
    ...parseVisionJSON(result.text),
  };
}

/**
 * Call Claude for tasting note synthesis.
 */
async function callLLM(prompt) {
  try {
    const result = await aiClient.createMessage("synthesis", {
      system: prompt.system,
      content: prompt.user,
    });
    return result.text;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(`Anthropic LLM error: ${err.status || err.message}`, 502);
  }
}

// ═══════════════════════════════════════════════════════════════
//  INTERNAL HELPERS
// ═══════════════════════════════════════════════════════════════

/**
 * Parse a JSON response from a vision model, handling markdown fences.
 */
function parseVisionJSON(content) {
  try {
    const clean = content.replace(/```json\s*|```\s*/g, "").trim();
    const parsed = JSON.parse(clean);
    return {
      brand: parsed.brand || null,
      product: parsed.product || null,
      vintage: parsed.vintage || null,
      region: parsed.region || null,
      country: parsed.country || null,
      category: parsed.category || null,
      subcategory: parsed.subcategory || null,
      confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0,
    };
  } catch {
    return {
      brand: null, product: null, vintage: null,
      region: null, country: null, category: null,
      subcategory: null, confidence: 0,
    };
  }
}

/**
 * Match vision AI output against our bottle database.
 * Returns the best match and alternatives.
 */
async function matchBottle(visionResult) {
  const { product, brand, vintage, category, confidence: aiConfidence } = visionResult;

  if (!product && !brand) {
    return { bottle: null, confidence: 0, alternatives: [] };
  }

  // Strategy 1: Try exact name match
  const searchTerms = [product, brand].filter(Boolean);
  let bottles = [];

  for (const term of searchTerms) {
    if (!term) continue;
    const found = await prisma.bottle.findMany({
      where: {
        OR: [
          { name: { contains: term, mode: "insensitive" } },
          { producer: { contains: term, mode: "insensitive" } },
        ],
      },
      select: bottleSelectFields(),
      take: 5,
    });
    bottles.push(...found);
  }

  // Deduplicate
  const seen = new Set();
  bottles = bottles.filter(b => {
    if (seen.has(b.id)) return false;
    seen.add(b.id);
    return true;
  });

  if (bottles.length === 0) {
    return { bottle: null, confidence: 0, alternatives: [] };
  }

  // Score each match
  const scored = bottles.map(b => {
    let score = 0;

    // Name similarity
    if (product && b.name.toLowerCase().includes(product.toLowerCase())) score += 0.4;
    if (brand && b.producer?.toLowerCase().includes(brand.toLowerCase())) score += 0.2;
    if (vintage && b.vintage === String(vintage)) score += 0.15;
    if (category && b.category === category) score += 0.1;

    // Blend with AI's own confidence
    const blended = (score + (aiConfidence || 0)) / 2;

    return { bottle: b, confidence: Math.min(blended, 1.0) };
  });

  scored.sort((a, b) => b.confidence - a.confidence);

  return {
    bottle: scored[0].bottle,
    confidence: scored[0].confidence,
    alternatives: scored.slice(1, 4).map(s => s.bottle),
  };
}

/**
 * The bottle a label shows: the catalogue's, when it has that product, or else the one
 * found on the web (saved to the catalogue, so the next scan of it is a plain lookup).
 * The catalogue's near misses (same producer, another wine) become alternatives.
 */
async function identifyBottle(visionResult) {
  const matchResult = await matchBottle(visionResult);
  if (isSameProduct(matchResult.bottle, visionResult)) return matchResult;
  if (!visionResult.product && !visionResult.brand) return matchResult;
  if ((visionResult.confidence || 0) < config.scan.lookupMinConfidence) return matchResult;

  const nearMisses = [matchResult.bottle, ...matchResult.alternatives].filter(Boolean);
  const details = await findLabelOnline(visionResult);
  if (!details) return matchResult;

  const bottle = await saveBottle(details);
  return {
    bottle,
    confidence: visionResult.confidence,
    alternatives: nearMisses.filter((b) => b.id !== bottle.id).slice(0, 3),
  };
}

/**
 * Whether a catalogue bottle is the product a label shows, not just another one by the
 * same producer: the names contain one another, and the vintages agree when both are known.
 */
function isSameProduct(bottle, { product, vintage }) {
  if (!bottle || !product) return false;
  const name = bottle.name.toLowerCase();
  const read = product.toLowerCase();
  if (!name.includes(read) && !read.includes(name)) return false;
  return !vintage || !bottle.vintage || bottle.vintage === String(vintage);
}

/**
 * The product a label shows, from the web; or, when the web has nothing, as Claude read it
 * off a clearly read label. Null when neither will do. A failed lookup doesn't fail the scan.
 */
async function findLabelOnline(visionResult) {
  const { brand, product, vintage, region, country, category, subcategory } = visionResult;
  const label = [
    brand && `Producer or brand: ${brand}`,
    product && `Product: ${product}`,
    vintage && `Vintage: ${vintage}`,
    region && `Region: ${region}`,
    country && `Country: ${country}`,
    category && `Type: ${category}`,
    subcategory && `Style: ${subcategory}`,
  ].filter(Boolean).join("\n");

  let found = [];
  try {
    found = await findBottlesOnline(
      `A player photographed a bottle label. It reads:\n${label}\n\n` +
      "Find this exact product. Return it alone, or [] if no product matches the label.",
      1
    );
  } catch (err) {
    console.error(`[AI] Web lookup failed for a label (${product || brand}):`, err.message);
  }
  // The label's vintage stands when the web didn't say which vintage it found
  if (found.length > 0) return { ...found[0], vintage: found[0].vintage || cleanBottleDetails({ name: "-", vintage }).vintage };

  if (!product || (visionResult.confidence || 0) < config.scan.saveFromLabelMinConfidence) return null;
  return cleanBottleDetails({
    name: product, producer: brand, vintage, region, country, category, subcategory,
  });
}

const WEB_SEARCH_TOOL = { type: "web_search_20260318", name: "web_search", max_uses: 3 };

const LOOKUP_SYSTEM = `You find real drinks (wine, beer, spirits and other alcoholic drinks) that are or were sold commercially, by searching the web, for a tasting game's bottle catalogue.
Only return products you found on the web. Never invent a product, and leave a field null rather than guess it.
Reply with ONLY a JSON array, no markdown and no other text. Each item:
{
  "name": "the product's name as its producer sells it, without the vintage, e.g. Bin 389 Cabernet Shiraz",
  "producer": "producer, winery, brewery or distillery",
  "vintage": "the year as 4 digits, or null for non-vintage or unknown",
  "region": "region of origin, or null",
  "country": "country of origin, or null",
  "category": "WINE" or "BEER" or "SPIRITS" or "SAKE" or "OTHER",
  "subcategory": "style, e.g. Shiraz, Pale Ale, Single Malt, or null",
  "varietal": "grape varieties for a wine, or null",
  "abv": alcohol by volume as a number, e.g. 14.5, or null,
  "volume": "bottle size, e.g. 750ml, or null",
  "description": "one or two plain sentences about the product, or null",
  "pageUrl": "the URL of the web page you found this exact product on, best the producer's or a retailer's product page, or null",
  "imageUrl": "the URL of a photo of this product's bottle or label that you saw on the web, or null; never make one up"
}
If nothing matches, reply with [].`;

/**
 * Search the web for drinks, with Claude. Returns cleaned bottle details (not saved), at most `limit`.
 * Throws when the AI call fails.
 */
async function findBottlesOnline(request, limit) {
  const { text } = await aiClient.createMessage("lookup", {
    system: LOOKUP_SYSTEM,
    content: request,
    tools: [WEB_SEARCH_TOOL],
  });
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/```json\s*|```\s*/g, "").trim());
  } catch {
    console.error("[AI] Web lookup reply was not JSON:", text.slice(0, 200));
    return [];
  }
  if (!Array.isArray(parsed)) parsed = [parsed];
  const found = parsed.filter((raw) => cleanBottleDetails(raw)).slice(0, limit);
  return Promise.all(found.map(withPicture));
}

/**
 * Cleaned bottle details, with the bottle's public picture as its imageUrl when the web has one
 * (the page or image the lookup found, checked to be a real image). No imageUrl when it hasn't.
 */
async function withPicture(raw) {
  const details = cleanBottleDetails(raw);
  const imageUrl = await findBottleImage({ imageUrl: raw.imageUrl, pageUrl: raw.pageUrl });
  return imageUrl ? { ...details, imageUrl } : details;
}

const CATEGORIES = DRINK_CATEGORIES;

/** Bottle details fit to save, from an AI reply: known fields only, trimmed and bounded. Null without a name. */
function cleanBottleDetails(raw) {
  if (!raw || typeof raw !== "object") return null;
  const text = (value, max) => {
    if (typeof value !== "string" && typeof value !== "number") return null;
    const clean = String(value).replace(/\s+/g, " ").trim();
    return clean ? clean.slice(0, max) : null;
  };
  const name = text(raw.name, 200);
  if (!name) return null;
  const vintage = text(raw.vintage, 4);
  const abv = typeof raw.abv === "number" && raw.abv > 0 && raw.abv <= 100 ? raw.abv : null;
  const category = typeof raw.category === "string" ? raw.category.toUpperCase() : null;
  return {
    name,
    producer: text(raw.producer, 200),
    vintage: vintage && /^\d{4}$/.test(vintage) ? vintage : null,
    region: text(raw.region, 200),
    country: text(raw.country, 100),
    category: CATEGORIES.includes(category) ? category : "OTHER",
    subcategory: text(raw.subcategory, 100),
    varietal: text(raw.varietal, 200),
    abv,
    volume: text(raw.volume, 50),
    description: text(raw.description, 600),
  };
}

/**
 * Save a bottle found on the web to the catalogue, or return the one already there with the
 * same name, producer and vintage.
 */
async function saveBottle(details) {
  const existing = await prisma.bottle.findFirst({
    where: {
      name: { equals: details.name, mode: "insensitive" },
      producer: details.producer ? { equals: details.producer, mode: "insensitive" } : null,
      vintage: details.vintage,
    },
    select: bottleSelectFields(),
  });
  if (existing) {
    // A bottle saved without a picture gets the one this lookup found
    if (!existing.imageUrl && details.imageUrl) {
      return prisma.bottle.update({ where: { id: existing.id }, data: { imageUrl: details.imageUrl }, select: bottleSelectFields() });
    }
    return existing;
  }
  return prisma.bottle.create({ data: details, select: bottleSelectFields() });
}

/**
 * Enforce free-tier scan limit (Section 8.1).
 */
async function enforceScanLimit(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      subscriptionTier: true,
      monthlyScansUsed: true,
      scanResetDate: true,
      bonusScans: true,
    },
  });

  if (user.subscriptionTier === "PRO") return; // unlimited

  const { allowed, needsReset } = checkScanLimit(user);

  if (needsReset) {
    await prisma.user.update({
      where: { id: userId },
      data: { monthlyScansUsed: 0, scanResetDate: new Date() },
    });
    if (allowed) return; // reset happened, they have full allowance
  }

  if (!allowed) {
    throw new AppError(
      `Monthly scan limit reached (${getSetting("freeMonthlyScans")} scans). Upgrade to Pro for unlimited scans.`,
      429
    );
  }
}

/**
 * Count a scan: against this month's free scans while any are left (and always for Pro, which
 * counts but has no limit), else it uses one of the player's extra scans (bonusScans).
 */
async function incrementScanCount(userId) {
  const monthly = await prisma.user.updateMany({
    where: {
      id: userId,
      OR: [{ subscriptionTier: "PRO" }, { monthlyScansUsed: { lt: getSetting("freeMonthlyScans") } }],
    },
    data: { monthlyScansUsed: { increment: 1 } },
  });
  if (monthly.count) return;
  const extra = await prisma.user.updateMany({
    where: { id: userId, bonusScans: { gt: 0 } },
    data: { bonusScans: { decrement: 1 } },
  });
  if (extra.count) return;
  // Neither left: two scans at once both passed the check. Count it over the allowance.
  await prisma.user.update({ where: { id: userId }, data: { monthlyScansUsed: { increment: 1 } } });
}

/**
 * Standard select fields for bottle queries.
 */
function bottleSelectFields() {
  return {
    id: true,
    name: true,
    producer: true,
    vintage: true,
    region: true,
    country: true,
    category: true,
    subcategory: true,
    barcode: true,
    imageUrl: true,
  };
}

module.exports = {
  scanLabel,
  scanBarcode,
  searchBottles,
  lookUpBottles,
  confirmBottle,
  getTastingNotes,
  sourceTastingNotes,
  getFlavourTaxonomy,
  searchFlavours,
};
