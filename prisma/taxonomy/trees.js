/**
 * CinCin's flavour taxonomy (Priority 10): one tree per drink, three levels deep.
 *
 *   origin group  →  cluster (a flavour group, 1 point)  →  descriptor (a specific note, 2 points)
 *
 * This file is the source of the FlavourNode rows. `node prisma/taxonomy/build.js <name>` writes a
 * migration that upserts them (prisma/migrations/<timestamp>_<name>/migration.sql), and
 * tests/taxonomyTrees.test.js checks the trees and that the newest such migration matches this file.
 *
 * Taste levels: a game played at a level sees every node at or below it.
 *   C = Casual, E = Enthusiast, X = Expert
 * A cluster's `mode` defaults to Casual. Its descriptors are written as "casual | enthusiast | expert",
 * comma-separated within each tier, and a descriptor is never below its cluster's level. An origin
 * group is at the lowest level of its clusters.
 *
 * Names are unique within a drink, whatever their level, so a typed guess names one node. A node's id
 * is made from its drink, level and name when it is first added (see build.js); to rename one after
 * release, keep its old id with `id: "..."` so guesses and notes that point at it still do.
 *
 * Colours are clusters' fills on the wheel (#RRGGBB). Wine's are the marketing poster's. Clusters of
 * a faults group with no colour take the fault colours in turn (src/utils/wheelColours.js).
 *
 * Aliases (Priority 11) are other words for a node, which a typed guess or a tasting note may use:
 * a cluster's are listed in `aliases`, a descriptor's in brackets after it, split by "/", as in
 * "passionfruit (passion fruit / granadilla)". They are unique within a drink, as names are, and
 * never appear on the wheel. Plurals need none: "cherries" finds cherry.
 */

const C = "CASUAL";
const E = "ENTHUSIAST";
const X = "EXPERT";

const TREES = {
  WINE: [
    { name: "Fruit", clusters: [
      { name: "Red fruit", colour: "#D93A3A", aliases: ["red berries", "red berry"], descriptors: "cherry (red cherry), strawberry, raspberry | redcurrant (red currant), cranberry" },
      { name: "Black fruit", colour: "#8A1C3A", aliases: ["dark fruit", "black berries"], descriptors: "blackberry (bramble), blackcurrant (cassis / black currant), plum, black cherry | blueberry" },
      { name: "Tree / stone / green fruit", colour: "#F0A865", aliases: ["stone fruit", "tree fruit", "green fruit", "orchard fruit"], descriptors: "apple, pear, peach, apricot | nectarine, white peach" },
      { name: "Citrus", colour: "#8CC63F", aliases: ["citrus fruit", "citrusy"], descriptors: "lemon, lime, grapefruit | orange peel (orange zest), tangerine (mandarin)" },
      { name: "Tropical fruit", colour: "#EE8547", aliases: ["tropical"], descriptors: "pineapple, mango, passionfruit (passion fruit) | banana, lychee (litchi) | guava" },
      { name: "Dried fruit", colour: "#DB8AB0", aliases: ["cooked fruit", "jammy"], descriptors: "raisin, fig, prune | date, fruitcake" },
    ]},
    { name: "Vineyard", clusters: [
      { name: "Floral", colour: "#8C84C2", aliases: ["flowers", "flowery"], descriptors: "rose, violet (violets) | honeysuckle, orange blossom, elderflower" },
      { name: "Spice / herbal", colour: "#2AA79E", aliases: ["spice", "spicy", "herbal", "herbs"], descriptors: "black pepper (pepper / peppery), mint (minty) | eucalyptus, liquorice (licorice), dried herbs (dried herb) | aniseed (anise)" },
      { name: "Vegetable / herbaceous", colour: "#4C9E5E", aliases: ["herbaceous", "vegetal", "green"], descriptors: "cut grass (grass / grassy), green pepper (capsicum / bell pepper) | asparagus | tomato leaf, blackcurrant leaf" },
      { name: "Earth / mineral", colour: "#95A84A", aliases: ["mineral", "minerality"], descriptors: "wet stone (stony), earth (earthy) | flint (flinty), chalk (chalky) | graphite (pencil lead)" },
      { name: "Noble rot", colour: "#B9A6DB", mode: E, aliases: ["botrytis"], descriptors: " | honey (honeyed), ginger | saffron, marmalade" },
    ]},
    { name: "Winemaking", clusters: [
      { name: "Microbial / yeast / lees", colour: "#C6D44A", aliases: ["yeast", "yeasty", "lees", "autolysis"], descriptors: "bread (bready), butter (buttery) | brioche, biscuit (biscuity), cream (creamy) | yoghurt (yogurt)" },
      { name: "Oak", colour: "#C99B4A", aliases: ["oaky", "wood", "woody"], descriptors: "vanilla, toast (toasty), smoke (smoky), chocolate (dark chocolate / cocoa) | coconut, cedar (cedarwood), clove (cloves), coffee (mocha / espresso)" },
    ]},
    { name: "Age", clusters: [
      { name: "Ageing / bottle age", colour: "#B7793A", aliases: ["aged", "bottle age", "maturity"], descriptors: "tobacco (cigar box), leather, mushroom, caramel | forest floor (undergrowth), walnut, toffee | petrol (kerosene)" },
    ]},
    { name: "Faults", clusters: [
      { name: "Cork taint", mode: E, aliases: ["corked", "tca"], descriptors: " | wet cardboard, musty (mouldy) | damp cellar" },
      { name: "Oxidised", mode: E, aliases: ["oxidized", "oxidation"], descriptors: " | bruised apple, sherried" },
      { name: "Volatile acidity", mode: E, aliases: ["va"], descriptors: " | vinegar (vinegary), nail polish (nail polish remover / acetone)" },
      { name: "Reduction", mode: E, aliases: ["reductive", "reduced"], descriptors: " | rotten egg (eggy), struck match (matchstick) | cabbage" },
      { name: "Brettanomyces", mode: E, aliases: ["brett"], descriptors: " | barnyard (farmyard) | sticking plaster (band-aid)" },
    ]},
  ],

  BEER: [
    { name: "Malt", clusters: [
      { name: "Bready & cereal", colour: "#D9B26F", aliases: ["malt", "malty", "grainy"], descriptors: "bread (bready), biscuit (biscuity / biscuit malt) | cracker, cereal" },
      { name: "Caramel & toffee", colour: "#B8742F", aliases: ["crystal malt", "caramel malt"], descriptors: "caramel, toffee | honey, brown sugar | molasses (treacle)" },
      { name: "Roasted", colour: "#5A3A26", aliases: ["roast", "roasty"], descriptors: "coffee (espresso), dark chocolate (chocolate), toast (toasty) | cocoa, burnt | liquorice (licorice)" },
    ]},
    { name: "Hops", clusters: [
      { name: "Citrus", colour: "#A9CB3D", aliases: ["citrusy", "citrus hops"], descriptors: "grapefruit, lemon, orange (orange peel / citrus peel) | lime | tangerine (mandarin)" },
      { name: "Tropical fruit", colour: "#F09A3E", aliases: ["tropical", "tropical hops"], descriptors: "mango, passionfruit (passion fruit), pineapple | guava | lychee (litchi)" },
      { name: "Pine & resin", colour: "#3F7A57", aliases: ["piney"], descriptors: "pine | resin (pine resin / resinous) | dank" },
      { name: "Floral & herbal", colour: "#9A8FC9", aliases: ["floral", "herbal"], descriptors: "grass (grassy) | hay, chamomile | geranium" },
      { name: "Earthy & spicy", colour: "#8C7A3E", mode: E, aliases: ["spicy hops", "earthy hops"], descriptors: " | earthy, black pepper (pepper) | tea leaf" },
    ]},
    { name: "Yeast", clusters: [
      { name: "Fruity esters", colour: "#DB6F8A", aliases: ["esters", "fruity"], descriptors: "banana, pear | apple, bubblegum | apricot" },
      { name: "Spicy phenols", colour: "#2AA79E", mode: E, aliases: ["phenols", "phenolic"], descriptors: " | clove (cloves) | white pepper, nutmeg" },
      { name: "Funky & sour", colour: "#C6D44A", mode: E, aliases: ["funky", "sour", "tart", "brett"], descriptors: " | barnyard (farmyard), lactic | acetic (vinegar), horse blanket" },
    ]},
    { name: "Additions & barrel", clusters: [
      { name: "Added fruit", colour: "#D93A3A", mode: E, aliases: ["fruit beer"], descriptors: " | cherry (cherries), raspberry | peach" },
      { name: "Vanilla & spice", colour: "#C99B4A", aliases: ["spiced"], descriptors: "vanilla | coconut, cinnamon | chilli (chili)" },
      { name: "Barrel", colour: "#B7793A", mode: E, aliases: ["barrel aged", "barrel-aged", "wood"], descriptors: " | oak (oaky), bourbon (whiskey) | sherry, raisin" },
    ]},
    { name: "Faults", clusters: [
      { name: "Diacetyl", mode: E, aliases: ["buttery"], descriptors: " | butter | butterscotch" },
      { name: "Light-struck", mode: E, aliases: ["lightstruck", "skunked"], descriptors: " | skunk (skunky) | burnt rubber" },
      { name: "Stale", mode: E, aliases: ["oxidised", "oxidized"], descriptors: " | wet cardboard (cardboard) | papery" },
      { name: "Cooked vegetable", mode: E, aliases: ["dms"], descriptors: " | cooked corn (sweetcorn / creamed corn) | cabbage" },
      { name: "Acetaldehyde", mode: E, descriptors: " | green apple | emulsion paint" },
    ]},
  ],

  SPIRITS: [
    { name: "Fruit", clusters: [
      { name: "Fresh fruit", colour: "#F0A865", aliases: ["orchard fruit", "stone fruit", "fruity"], descriptors: "apple, pear | peach, apricot" },
      { name: "Citrus", colour: "#8CC63F", aliases: ["citrusy"], descriptors: "lemon, orange peel (orange / orange zest) | grapefruit, lime" },
      { name: "Red & dark fruit", colour: "#8A1C3A", aliases: ["red fruit", "dark fruit", "berries"], descriptors: "cherry | blackcurrant (cassis), plum | strawberry" },
      { name: "Tropical fruit", colour: "#EE8547", mode: E, aliases: ["tropical"], descriptors: " | pineapple, banana | mango" },
      { name: "Dried fruit", colour: "#DB8AB0", aliases: ["sherried", "fruitcake"], descriptors: "raisin (sultana), fig | prune, date | dried apricot" },
    ]},
    { name: "Botanical", clusters: [
      { name: "Floral", colour: "#8C84C2", aliases: ["flowers"], descriptors: "rose | heather, lavender | violet" },
      { name: "Herbal", colour: "#2AA79E", aliases: ["herbs", "botanicals"], descriptors: "juniper, mint | coriander seed (coriander), aniseed (anise) | angelica" },
      { name: "Spice", colour: "#B5534B", aliases: ["spicy", "rye spice"], descriptors: "cinnamon, black pepper (pepper / peppery) | clove (cloves), nutmeg, ginger, white pepper | cardamom" },
    ]},
    { name: "Base spirit", clusters: [
      { name: "Grain & cereal", colour: "#D9B26F", aliases: ["grain", "grainy"], descriptors: "malt (malty), cereal | porridge, biscuit | grain husk" },
      { name: "Agave & green", colour: "#4C9E5E", aliases: ["agave", "vegetal"], descriptors: "cooked agave | grass (grassy) | olive brine, green chilli" },
      { name: "Sugar & honey", colour: "#D9A441", aliases: ["sweet", "sugary"], descriptors: "honey (honeyed), molasses (treacle) | brown sugar | cane juice" },
    ]},
    { name: "Cask & smoke", clusters: [
      { name: "Oak", colour: "#C99B4A", aliases: ["oaky", "wood", "woody"], descriptors: "vanilla (vanilla cream) | toasted oak, cedar, coconut | sawdust" },
      { name: "Caramel & toffee", colour: "#B8742F", descriptors: "caramel, toffee | butterscotch | fudge" },
      { name: "Nutty & chocolate", colour: "#7A4A2E", aliases: ["nutty"], descriptors: "chocolate (dark chocolate / cocoa), coffee | walnut, almond | marzipan" },
      { name: "Smoke & peat", colour: "#5E6A72", descriptors: "smoke (smoky), peat (peaty) | bonfire, iodine (medicinal) | tar, ash" },
      { name: "Aged & rancio", colour: "#B7793A", mode: E, aliases: ["aged"], descriptors: " | leather, tobacco | rancio, furniture polish" },
    ]},
    { name: "Faults", clusters: [
      { name: "Sulphur", mode: E, aliases: ["sulphury", "sulfur"], descriptors: " | struck match (matchstick) | rubber" },
      { name: "Feinty", mode: E, aliases: ["feints"], descriptors: " | musty | sweaty" },
      { name: "Solvent", mode: E, aliases: ["solventy"], descriptors: " | nail polish (acetone) | glue" },
    ]},
  ],

  SAKE: [
    { name: "Fruit & flower", clusters: [
      { name: "Orchard fruit", colour: "#F0A865", aliases: ["fruity"], descriptors: "apple, pear | white peach, green apple" },
      { name: "Melon & tropical", colour: "#EE8547", aliases: ["tropical", "ginjo aroma"], descriptors: "melon, banana | pineapple, lychee (litchi) | mango" },
      { name: "Citrus", colour: "#8CC63F", mode: E, aliases: ["citrusy"], descriptors: " | yuzu, lemon | sudachi, grapefruit" },
      { name: "Floral", colour: "#8C84C2", mode: E, aliases: ["flowers"], descriptors: " | white flowers (white flower) | cherry blossom (sakura), violet, jasmine" },
    ]},
    { name: "Rice & koji", clusters: [
      { name: "Rice", colour: "#E3D3AE", aliases: ["ricey"], descriptors: "steamed rice (cooked rice), rice cracker (senbei) | mochi | rice bran" },
      { name: "Nutty", colour: "#C9A66B", aliases: ["nuts"], descriptors: "almond, chestnut | sesame | walnut" },
      { name: "Koji & umami", colour: "#A6B04A", mode: E, aliases: ["koji", "umami"], descriptors: " | shiitake (mushroom), dashi | seaweed, miso" },
    ]},
    { name: "Brewing", clusters: [
      { name: "Lactic & creamy", colour: "#E6C98F", aliases: ["lactic", "creamy", "milky"], descriptors: "yoghurt (yogurt), cream | butter | sour milk" },
      { name: "Sweet", colour: "#D9A441", aliases: ["sweetness"], descriptors: "honey | marshmallow | cotton candy (candy floss / fairy floss)" },
      { name: "Mineral & clean", colour: "#95A84A", mode: E, aliases: ["mineral", "clean", "crisp"], descriptors: " | wet stone, spring water | saline (salty), chalk" },
    ]},
    { name: "Age", clusters: [
      { name: "Aged & savoury", colour: "#B7793A", mode: E, aliases: ["aged", "koshu"], descriptors: " | soy sauce, caramel | sherry, raisin" },
      { name: "Cedar wood", colour: "#C99B4A", mode: X, aliases: ["taru", "taruzake"], descriptors: " | | cedar, smoke (smoky)" },
    ]},
    { name: "Faults", clusters: [
      { name: "Stale", mode: E, aliases: ["hineka"], descriptors: " | wet cardboard (cardboard) | rancid nut" },
      { name: "Light-struck", mode: E, aliases: ["lightstruck"], descriptors: " | skunk (skunky) | burnt plastic" },
    ]},
  ],
};

module.exports = { TREES, MODES: [C, E, X] };
