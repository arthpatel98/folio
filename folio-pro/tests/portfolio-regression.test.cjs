// Run from folio-pro/ with node --test tests/portfolio-regression.test.cjs after npm ci.
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { compileFunction } = require("node:vm");
const ts = require("typescript");

// Exercise the real store with isolated browser storage. No account or server is needed.
const saved = new Map();
const storage = {
  getItem: key => saved.get(key) ?? null,
  setItem: (key, value) => saved.set(key, String(value)),
  removeItem: key => saved.delete(key),
};
global.window = { localStorage: storage, dispatchEvent() {} };
const cache = new Map();
function load(name) {
  if (!name.startsWith("@/")) return require(name);
  if (cache.has(name)) return cache.get(name);
  const filename = resolve(__dirname, "..", name.slice(2) + ".ts");
  const js = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  cache.set(name, exports);
  compileFunction(js, ["exports", "require", "CustomEvent"], { filename })(
    exports, load, class CustomEvent {}
  );
  return exports;
}

const { usePortfolioStore: store } = load("@/store/portfolio-store");
const { getStockTaxLots, saveDcaPositions } = load("@/lib/dca-storage");
const { holdingsSubtotal } = load("@/lib/calculations/portfolio");
const { RECOVERY_VERSION } = load("@/lib/recovery-data");
const roth = "fidelity-roth";
const state = () => store.getState();
const initializedWithoutCache = state().hasHydrated;
const lots = () => getStockTaxLots(roth, "XYZ");
const stock = { assetType: "stock", symbol: "XYZ", company: "Example", sector: "Other",
  shares: 1, averageCost: 3, currentPrice: 3, previousClose: 3, dividendYield: 0, updatedAt: "" };
const basis = { todayBuyPriceBySymbol: {}, todayOptionSymbols: new Set() };
function trade(action, quantity, price, fees = 0, extra = {}) {
  const result = state().executeTrade({ holding: stock, action, quantity, price, fees, tradeDate: "2026-12-22", ...extra });
  assert.equal(result.ok, true, result.message);
  return state().transactions[0];
}
function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-8, String(actual) + " should be " + expected);
}
beforeEach(() => {
  saved.clear();
  storage.setItem("folio-dca-portfolio-id-schema-version", "2");
  saveDcaPositions([]);
  const empty = () => ({ [roth]: [], robinhood: [], "fidelity-401k": [] });
  store.setState({ holdingsByPortfolio: empty(), transactionsByPortfolio: empty(),
    cashByPortfolio: { [roth]: 10000, robinhood: 10000, "fidelity-401k": 0 }, recoveryVersion: RECOVERY_VERSION });
  state().setActivePortfolio(roth);
});

test("a fresh browser finishes hydration without a saved portfolio", () => {
  assert.equal(initializedWithoutCache, true);
});

test("Roth round trip nets both fees exactly once, including after reload", async () => {
  const buy = trade("buy", 300, 3, 1.50);
  assert.equal(buy.realizedGain, undefined);
  assert.equal(state().cash, 9098.50);
  assert.equal(state().holdings[0].averageCost, 3);
  await store.persist.rehydrate();
  const sale = trade("sell", 300, 4, 1.50);
  assert.equal(sale.realizedGain, 297);
  assert.equal(sale.realizedShortTermGain, 297);
  assert.equal(sale.taxLots[0].realizedGain, 297);
  assert.equal(sale.fees, 1.50);
  assert.equal(sale.cashImpact, 1198.50);
  assert.equal(state().cash, 10297);
  assert.equal(lots().length, 0);
  assert.equal(state().holdings.length, 0);
});

test("partial closes leave only the unused purchase fee on the original lot", () => {
  trade("buy", 300, 3, 1.50);
  assert.equal(trade("sell", 100, 4, 1.50).realizedGain, 98);
  assert.equal(lots()[0].remainingPurchaseFeeCents, 100);
  assert.equal(state().holdings[0].averageCost, 3);
  assert.equal(trade("sell", 200, 4, 1.50).realizedGain, 197.50);
  assert.equal(state().cash, 10295.50);
});

test("fractional shares allocate indivisible cents once across repeated closes", () => {
  trade("buy", 1.5, 5, 0.01);
  const sales = [1, 2, 3].map(() => trade("sell", 0.5, 5));
  close(sales.reduce((sum, tx) => sum + tx.realizedGain, 0), -0.01);
  assert.equal(lots().length, 0);
});

test("mixed short and long lots retain separate winning and losing net P/L", () => {
  trade("buy", 100, 8, 3, { tradeDate: "2025-01-01" });
  trade("buy", 100, 0.5, 1, { tradeDate: "2026-11-05" });
  const sale = trade("sell", 200, 5, 2);
  assert.equal(sale.realizedLongTermGain, -304);
  assert.equal(sale.realizedShortTermGain, 448);
  assert.equal(sale.realizedGain, 144);
  assert.equal(sale.taxLots.reduce((sum, lot) => sum + lot.saleFeeCents, 0), 200);
});

for (const method of ["fifo", "lifo", "highest-cost", "custom"]) {
  test(method + " consumes fees from only the selected purchase lot", () => {
    trade("buy", 10, 3, 1, { tradeDate: "2026-11-01" });
    trade("buy", 10, 5, 2, { tradeDate: "2026-12-01" });
    const sale = trade("sell", 5, 4, 0.50, { taxLotMethod: method, customTaxLots: { [lots()[1].id]: 5 } });
    const first = method === "fifo";
    assert.equal(sale.realizedGain, first ? 4 : -6.50);
    assert.deepEqual(lots().map(lot => lot.remainingPurchaseFeeCents), first ? [50, 200] : [100, 100]);
  });
}

test("invalid custom sales leave all shares, fees, cash and transactions alone", () => {
  trade("buy", 3, 5, 1);
  const before = [...saved];
  const result = state().executeTrade({ holding: stock, action: "sell", quantity: 2, price: 6,
    fees: 0.75, taxLotMethod: "custom", customTaxLots: { [lots()[0].id]: 1 } });
  assert.equal(result.ok, false);
  assert.deepEqual([...saved], before);
});

test("legacy lots and average-cost sales require no migration or inferred fees", () => {
  const historical = { id: "old", type: "sell", symbol: "XYZ", fees: 2, realizedGain: 15, date: "2026-10-01", amount: 17 };
  state().addTransaction(historical);
  const previous = JSON.stringify(state().transactions);
  state().replaceHoldings([{ ...stock, shares: 20 }]);
  saveDcaPositions([{ id: "legacy", symbol: "XYZ", portfolioId: roth, sellPrice: 4,
    lots: [{ amount: 30, price: 3, shares: 10, date: "2026-02-01" }] }]);
  assert.equal(trade("sell", 10, 4, 1.25).realizedGain, 8.75);
  assert.equal(trade("sell", 10, 4, 1.25).realizedGain, 8.75);
  assert.equal(JSON.stringify(state().transactions.slice(2)), previous);
});

for (const id of ["robinhood", "fidelity-401k"]) {
  test(id + " still calculates gross stock gains", () => {
    state().setActivePortfolio(id);
    trade("buy", 300, 3, 1.50);
    assert.equal(getStockTaxLots(id, "XYZ")[0].remainingPurchaseFeeCents, undefined);
    assert.equal(trade("sell", 300, 4, 1.50).realizedGain, 300);
    assert.equal(state().cash, id === "robinhood" ? 10297 : 0);
  });
}

for (const direction of [1, -1]) {
  test((direction === 1 ? "long" : "short") + " Roth options use their own fees and the contract multiplier", () => {
    const holding = { ...stock, assetType: "option", company: "XYZ $5 Call", optionExpiry: "2027-02-19",
      optionType: direction === 1 ? "buy-call" : "sell-call", optionStrike: 5 };
    trade("buy", 2 * direction, 3, 1.50, { holding });
    trade("buy", 10, 3, 3);
    assert.equal(trade("sell", -direction, 3 + direction, 1.25, { holding }).realizedGain, 98);
    assert.equal(trade("sell", -direction, 3 + direction, 1.25, { holding }).realizedGain, 98);
    assert.equal(trade("sell", 10, 4, 0).realizedGain, 7);
    assert.equal(state().cash, 10203);
  });
}

test("401(k) day return and percentage match the reference subtotal", () => {
  const result = holdingsSubtotal([{ ...stock, currentPrice: 10070.04, previousClose: 9982.80 },
    { ...stock, symbol: "ABC", currentPrice: 8000, previousClose: 7900 }], basis);
  assert.equal(result.marketValue.toFixed(2), "18070.04");
  assert.equal(result.todayGain.toFixed(2), "187.24");
  assert.equal(result.todayPct.toFixed(2), "1.05");
});

test("loss, flat, empty and zero-denominator day returns stay finite", () => {
  const loss = holdingsSubtotal([{ ...stock, shares: 10, previousClose: 5, currentPrice: 4 }], basis);
  assert.equal(loss.todayGain, -10);
  assert.equal(loss.todayPct, -20);
  for (const data of [[], [stock], [{ ...stock, previousClose: 0 }]]) {
    assert.equal(holdingsSubtotal(data, basis).todayPct, 0);
  }
});

test("a stock's same-day purchase basis is independent of options on the same ticker", () => {
  const result = holdingsSubtotal([{ ...stock, shares: 100, previousClose: 9, currentPrice: 11 },
    { ...stock, assetType: "option", optionType: "sell-put", shares: -1, previousClose: 2, currentPrice: 1.5 }],
    { ...basis, todayBuyPriceBySymbol: { XYZ: 10 } });
  assert.equal(result.todayGain, 150);
  assert.equal(result.todayPct, 18.75);
});
