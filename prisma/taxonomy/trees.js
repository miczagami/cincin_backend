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
 */

const C = "CASUAL";
const E = "ENTHUSIAST";
const X = "EXPERT";

const TREES = {
  WINE: [
    { name: "Fruit", clusters: [
      { name: "Red fruit", colour: "#D93A3A", descriptors: "cherry, strawberry, raspberry | redcurrant, cranberry" },
      { name: "Black fruit", colour: "#8A1C3A", descriptors: "blackberry, blackcurrant, plum, black cherry | blueberry" },
      { name: "Tree / stone / green fruit", colour: "#F0A865", descriptors: "apple, pear, peach, apricot | nectarine, white peach" },
      { name: "Citrus", colour: "#8CC63F", descriptors: "lemon, lime, grapefruit | orange peel, tangerine" },
      { name: "Tropical fruit", colour: "#EE8547", descriptors: "pineapple, mango, passionfruit | banana, lychee | guava" },
      { name: "Dried fruit", colour: "#DB8AB0", descriptors: "raisin, fig, prune | date, fruitcake" },
    ]},
    { name: "Vineyard", clusters: [
      { name: "Floral", colour: "#8C84C2", descriptors: "rose, violet | honeysuckle, orange blossom, elderflower" },
      { name: "Spice / herbal", colour: "#2AA79E", descriptors: "black pepper, mint | eucalyptus, liquorice, dried herbs | aniseed" },
      { name: "Vegetable / herbaceous", colour: "#4C9E5E", descriptors: "cut grass, green pepper | asparagus | tomato leaf, blackcurrant leaf" },
      { name: "Earth / mineral", colour: "#95A84A", descriptors: "wet stone, earth | flint, chalk | graphite" },
      { name: "Noble rot", colour: "#B9A6DB", mode: E, descriptors: " | honey, ginger | saffron, marmalade" },
    ]},
    { name: "Winemaking", clusters: [
      { name: "Microbial / yeast / lees", colour: "#C6D44A", descriptors: "bread, butter | brioche, biscuit, cream | yoghurt" },
      { name: "Oak", colour: "#C99B4A", descriptors: "vanilla, toast, smoke, chocolate | coconut, cedar, clove, coffee" },
    ]},
    { name: "Age", clusters: [
      { name: "Ageing / bottle age", colour: "#B7793A", descriptors: "tobacco, leather, mushroom, caramel | forest floor, walnut, toffee | petrol" },
    ]},
    { name: "Faults", clusters: [
      { name: "Cork taint", mode: E, descriptors: " | wet cardboard, musty | damp cellar" },
      { name: "Oxidised", mode: E, descriptors: " | bruised apple, sherried" },
      { name: "Volatile acidity", mode: E, descriptors: " | vinegar, nail polish" },
      { name: "Reduction", mode: E, descriptors: " | rotten egg, struck match | cabbage" },
      { name: "Brettanomyces", mode: E, descriptors: " | barnyard | sticking plaster" },
    ]},
  ],

  BEER: [
    { name: "Malt", clusters: [
      { name: "Bready & cereal", colour: "#D9B26F", descriptors: "bread, biscuit | cracker, cereal" },
      { name: "Caramel & toffee", colour: "#B8742F", descriptors: "caramel, toffee | honey, brown sugar | molasses" },
      { name: "Roasted", colour: "#5A3A26", descriptors: "coffee, dark chocolate, toast | cocoa, burnt | liquorice" },
    ]},
    { name: "Hops", clusters: [
      { name: "Citrus", colour: "#A9CB3D", descriptors: "grapefruit, lemon, orange | lime | tangerine" },
      { name: "Tropical fruit", colour: "#F09A3E", descriptors: "mango, passionfruit, pineapple | guava | lychee" },
      { name: "Pine & resin", colour: "#3F7A57", descriptors: "pine | resin | dank" },
      { name: "Floral & herbal", colour: "#9A8FC9", descriptors: "grass | hay, chamomile | geranium" },
      { name: "Earthy & spicy", colour: "#8C7A3E", mode: E, descriptors: " | earthy, black pepper | tea leaf" },
    ]},
    { name: "Yeast", clusters: [
      { name: "Fruity esters", colour: "#DB6F8A", descriptors: "banana, pear | apple, bubblegum | apricot" },
      { name: "Spicy phenols", colour: "#2AA79E", mode: E, descriptors: " | clove | white pepper, nutmeg" },
      { name: "Funky & sour", colour: "#C6D44A", mode: E, descriptors: " | barnyard, lactic | acetic, horse blanket" },
    ]},
    { name: "Additions & barrel", clusters: [
      { name: "Added fruit", colour: "#D93A3A", mode: E, descriptors: " | cherry, raspberry | peach" },
      { name: "Vanilla & spice", colour: "#C99B4A", descriptors: "vanilla | coconut, cinnamon | chilli" },
      { name: "Barrel", colour: "#B7793A", mode: E, descriptors: " | oak, bourbon | sherry, raisin" },
    ]},
    { name: "Faults", clusters: [
      { name: "Diacetyl", mode: E, descriptors: " | butter | butterscotch" },
      { name: "Light-struck", mode: E, descriptors: " | skunk | burnt rubber" },
      { name: "Stale", mode: E, descriptors: " | wet cardboard | papery" },
      { name: "Cooked vegetable", mode: E, descriptors: " | cooked corn | cabbage" },
      { name: "Acetaldehyde", mode: E, descriptors: " | green apple | emulsion paint" },
    ]},
  ],

  SPIRITS: [
    { name: "Fruit", clusters: [
      { name: "Fresh fruit", colour: "#F0A865", descriptors: "apple, pear | peach, apricot" },
      { name: "Citrus", colour: "#8CC63F", descriptors: "lemon, orange peel | grapefruit, lime" },
      { name: "Red & dark fruit", colour: "#8A1C3A", descriptors: "cherry | blackcurrant, plum | strawberry" },
      { name: "Tropical fruit", colour: "#EE8547", mode: E, descriptors: " | pineapple, banana | mango" },
      { name: "Dried fruit", colour: "#DB8AB0", descriptors: "raisin | fig, prune | date" },
    ]},
    { name: "Botanical", clusters: [
      { name: "Floral", colour: "#8C84C2", descriptors: "rose | heather, lavender | violet" },
      { name: "Herbal", colour: "#2AA79E", descriptors: "juniper, mint | coriander seed, aniseed | angelica" },
      { name: "Spice", colour: "#B5534B", descriptors: "cinnamon, black pepper | clove, nutmeg, ginger | cardamom" },
    ]},
    { name: "Base spirit", clusters: [
      { name: "Grain & cereal", colour: "#D9B26F", descriptors: "malt, cereal | porridge, biscuit | grain husk" },
      { name: "Agave & green", colour: "#4C9E5E", descriptors: "cooked agave | grass | olive brine, green chilli" },
      { name: "Sugar & honey", colour: "#D9A441", descriptors: "honey, molasses | brown sugar | cane juice" },
    ]},
    { name: "Cask & smoke", clusters: [
      { name: "Oak", colour: "#C99B4A", descriptors: "vanilla | toasted oak, cedar, coconut | sawdust" },
      { name: "Caramel & toffee", colour: "#B8742F", descriptors: "caramel, toffee | butterscotch | fudge" },
      { name: "Nutty & chocolate", colour: "#7A4A2E", descriptors: "chocolate, coffee | walnut, almond | marzipan" },
      { name: "Smoke & peat", colour: "#5E6A72", descriptors: "smoke, peat | bonfire, iodine | tar, ash" },
      { name: "Aged & rancio", colour: "#B7793A", mode: E, descriptors: " | leather, tobacco | rancio, furniture polish" },
    ]},
    { name: "Faults", clusters: [
      { name: "Sulphur", mode: E, descriptors: " | struck match | rubber" },
      { name: "Feinty", mode: E, descriptors: " | musty | sweaty" },
      { name: "Solvent", mode: E, descriptors: " | nail polish | glue" },
    ]},
  ],

  SAKE: [
    { name: "Fruit & flower", clusters: [
      { name: "Orchard fruit", colour: "#F0A865", descriptors: "apple, pear | white peach, green apple" },
      { name: "Melon & tropical", colour: "#EE8547", descriptors: "melon, banana | pineapple, lychee | mango" },
      { name: "Citrus", colour: "#8CC63F", mode: E, descriptors: " | yuzu, lemon | sudachi, grapefruit" },
      { name: "Floral", colour: "#8C84C2", mode: E, descriptors: " | white flowers | cherry blossom, violet, jasmine" },
    ]},
    { name: "Rice & koji", clusters: [
      { name: "Rice", colour: "#E3D3AE", descriptors: "steamed rice, rice cracker | mochi | rice bran" },
      { name: "Nutty", colour: "#C9A66B", descriptors: "almond, chestnut | sesame | walnut" },
      { name: "Koji & umami", colour: "#A6B04A", mode: E, descriptors: " | shiitake, dashi | seaweed, miso" },
    ]},
    { name: "Brewing", clusters: [
      { name: "Lactic & creamy", colour: "#E6C98F", descriptors: "yoghurt, cream | butter | sour milk" },
      { name: "Sweet", colour: "#D9A441", descriptors: "honey | marshmallow | cotton candy" },
      { name: "Mineral & clean", colour: "#95A84A", mode: E, descriptors: " | wet stone, spring water | saline, chalk" },
    ]},
    { name: "Age", clusters: [
      { name: "Aged & savoury", colour: "#B7793A", mode: E, descriptors: " | soy sauce, caramel | sherry, raisin" },
      { name: "Cedar wood", colour: "#C99B4A", mode: X, descriptors: " | | cedar, smoke" },
    ]},
    { name: "Faults", clusters: [
      { name: "Stale", mode: E, descriptors: " | wet cardboard | rancid nut" },
      { name: "Light-struck", mode: E, descriptors: " | skunk | burnt plastic" },
    ]},
  ],
};

module.exports = { TREES, MODES: [C, E, X] };
