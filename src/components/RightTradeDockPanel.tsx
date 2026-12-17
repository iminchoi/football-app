"use client";

import React from "react";
import { useTradeStore } from "@/store/useTradeStore";
import { TradeType } from "@/types";
import type { HistoricalMatchView } from "@/lib/historicalMatchPricing";
import PlayerOrderPanel from "@/components/PlayerOrderPanel";

interface RightTradeDockPanelProps {
  playerId: string | null;
  tradeType: TradeType;
  onChangeTradeType: (type: TradeType) => void;
  onClose: () => void;
  onRequireAuth: () => void;
  /** Finished past fixture the panel was opened from (display snapshot only). */
  historicalView?: HistoricalMatchView | null;
}

export default function RightTradeDockPanel({
  playerId,
  tradeType,
  onChangeTradeType,
  onClose,
  onRequireAuth,
  historicalView = null,
}: RightTradeDockPanelProps) {
  const player = useTradeStore((s) =>
    playerId ? s.players.find((p) => p.id === playerId) ?? null : null
  );

  if (!playerId || !player) return null;

  return (
    <aside className="hidden lg:flex w-[388px] shrink-0 sticky top-[64px] max-h-[calc(100vh-64px)] flex-col border-l border-[#D5DDE5] bg-[#FFFFFF]">
      <PlayerOrderPanel
        player={player}
        canonicalPlayerId={player.id}
        tradeType={tradeType}
        onChangeTradeType={onChangeTradeType}
        onRequireAuth={onRequireAuth}
        onClose={onClose}
        historicalView={historicalView}
      />
    </aside>
  );
}
