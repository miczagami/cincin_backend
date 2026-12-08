/**
 * A wine's style for the Cellar's filters (cincin_backend#97), worked out from its subcategory,
 * varietal and name, as bottles store no colour.
 */
const { wineStyle } = require("../src/utils/wineStyle");

const wine = (subcategory, extra = {}) => ({ category: "WINE", subcategory, ...extra });

describe("wineStyle", () => {
  test.each([
    ["Shiraz", "RED"],
    ["Cabernet Shiraz", "RED"],
    ["Cabernet Sauvignon", "RED"],
    ["Pinot Noir", "RED"],
    ["Shiraz Viognier", "RED"],
    ["Tempranillo", "RED"],
    ["Pinot Grigio", "WHITE"],
    ["Sauvignon Blanc", "WHITE"],
    ["Chardonnay", "WHITE"],
    ["Semillon", "WHITE"],
    ["Grüner Veltliner", "WHITE"],
    ["Rosé", "ROSE"],
    ["Grenache Rosé", "ROSE"],
    ["Sparkling", "SPARKLING"],
    ["Sparkling Shiraz", "SPARKLING"],
    ["Prosecco", "SPARKLING"],
    ["Blanc de Noirs", "SPARKLING"],
    ["Tawny", "FORTIFIED"],
    ["Rioja Blanco", "WHITE"],
    ["Cabernet Blanc", "WHITE"],
    ["Red blend", "RED"],
  ])("%s is %s", (subcategory, style) => {
    expect(wineStyle(wine(subcategory))).toBe(style);
  });

  test("the varietal says when the subcategory doesn't", () => {
    expect(wineStyle(wine("Field blend", { varietal: "Riesling" }))).toBe("WHITE");
  });

  test("the name says when neither does", () => {
    expect(wineStyle(wine(null, { name: "Jansz Tasmania Premium Cuvée NV Sparkling" }))).toBe("SPARKLING");
    expect(wineStyle(wine(null, { name: "Penfolds Bin 389 Cabernet Shiraz" }))).toBe("RED");
  });

  test("the name isn't read when the subcategory already says", () => {
    expect(wineStyle(wine("Pinot Noir", { name: "Port Phillip Estate Pinot Noir" }))).toBe("RED");
  });

  test("a word matches only whole: 'port' isn't Portugal, 'red' isn't Fred", () => {
    expect(wineStyle(wine(null, { name: "Fred's Portugal Selection" }))).toBeNull();
  });

  test("a wine nothing tells the style of has none", () => {
    expect(wineStyle(wine("Field blend"))).toBeNull();
    expect(wineStyle(wine(null))).toBeNull();
  });

  test.each(["BEER", "SPIRITS", "SAKE", "OTHER"])("a %s has no style, whatever its name says", (category) => {
    expect(wineStyle({ category, subcategory: "Red Ale", name: "Sparkling Ale" })).toBeNull();
  });
});
