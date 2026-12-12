"use client";

import { useEffect, useState } from "react";
import { DCA_UPDATED_EVENT, loadDcaPositions } from "@/lib/dca-storage";
import type { HoldingDayReturnBasis } from "@/lib/calculations/portfolio";

export function useHoldingDayReturnBasis(portfolioId?: string, enabled = true): HoldingDayReturnBasis {
  const [todayBuyPriceBySymbol, setTodayBuyPriceBySymbol] = useState<Record<string, number>>({});
  const [todayOptionSymbols, setTodayOptionSymbols] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!enabled) return;
    const refreshTodayBuyPrices = () => {
      const now = new Date();
      const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const next: Record<string, number> = {};
      const nextTodayOptionSymbols = new Set<string>();
      const positions = loadDcaPositions().filter((position) => (!portfolioId || portfolioId === "all" || position.portfolioId === portfolioId) && !position.id.includes("-option-"));
      positions.forEach((position) => {
        const activeLots = position.lots.filter((lot) => lot.date && lot.date !== "Future" && Number(lot.shares) > 0);
        if (!activeLots.length || !activeLots.every((lot) => lot.date === today)) return;
        const shares = activeLots.reduce((sum, lot) => sum + Number(lot.shares || 0), 0);
        const cost = activeLots.reduce((sum, lot) => sum + Number(lot.shares || 0) * Number(lot.price || 0), 0);
        if (shares > 0 && cost > 0) next[position.symbol.trim().toUpperCase()] = cost / shares;
      });
      setTodayBuyPriceBySymbol(next);
      setTodayOptionSymbols(nextTodayOptionSymbols);
    };
    refreshTodayBuyPrices();
    window.addEventListener(DCA_UPDATED_EVENT, refreshTodayBuyPrices);
    window.addEventListener("storage", refreshTodayBuyPrices);
    return () => { window.removeEventListener(DCA_UPDATED_EVENT, refreshTodayBuyPrices); window.removeEventListener("storage", refreshTodayBuyPrices); };
  }, [portfolioId, enabled]);

  return { todayBuyPriceBySymbol, todayOptionSymbols };
}
