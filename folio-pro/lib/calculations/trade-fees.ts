// Keep unallocated fees in whole cents. The last sale takes any remainder.
export function prorateFeeCents(cents: number, sold: number, available: number) {
  if (cents <= 0 || sold <= 0 || available <= 0) return 0;
  if (sold >= available - 1e-9) return cents;
  return Math.round(cents * sold / available);
}

type SaleLot = {
  lotId: string;
  quantity: number;
  costBasis: number;
  purchaseFeeCents?: number;
};

// The preview and the ledger can list the same lots in different orders.
// Allocate the selling fee once in stable order, then retain the caller's order.
export function rothStockSale<T extends SaleLot>(lots: T[], price: number, saleFee: number) {
  const feeCents = Math.round(saleFee * 100);
  const totalShares = lots.reduce((sum, lot) => sum + lot.quantity, 0);
  const saleFees = new Map<string, number>();
  let shares = 0;
  let allocated = 0;
  for (const lot of [...lots].sort((a, b) => a.lotId.localeCompare(b.lotId))) {
    shares += lot.quantity;
    const cumulative = prorateFeeCents(feeCents, shares, totalShares);
    saleFees.set(lot.lotId, cumulative - allocated);
    allocated = cumulative;
  }

  const results = lots.map(lot => {
    const saleFeeCents = saleFees.get(lot.lotId) ?? 0;
    const fees = (lot.purchaseFeeCents ?? 0) + saleFeeCents;
    const realizedGain = lot.quantity * price - lot.costBasis - fees / 100;
    return { ...lot, saleFeeCents, realizedGain };
  });
  return {
    lots: results,
    realizedGain: results.reduce((sum, lot) => sum + lot.realizedGain, 0),
    totalFeeCents: results.reduce((sum, lot) => sum + (lot.purchaseFeeCents ?? 0) + lot.saleFeeCents, 0),
  };
}
