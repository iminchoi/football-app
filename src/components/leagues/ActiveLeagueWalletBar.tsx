"use client";

import React from "react";
import Link from "next/link";
import { RotateCcw, Trophy } from "lucide-react";
import { useTradeStore } from "@/store/useTradeStore";

/**
 * Non-sticky active league wallet banner placed directly under `TopAssetHeader`.
 * Shown only while a league wallet is active, so default-wallet trading stays
 * clean and sticky sub-bars (`top-[64px]`) never collide with it.
 */
export default function ActiveLeagueWalletBar() {
  const user = useTradeStore((s) => s.user);
  const activeWalletId = useTradeStore((s) => s.activeWalletId);
  const cash = useTradeStore((s) => s.cash);
  const myLeagues = useTradeStore((s) => s.myLeagues);
  const activateWallet = useTradeStore((s) => s.activateWallet);

  if (!user || !activeWalletId) return null;

  const activeLeague =
    myLeagues.find((league) => league.walletId === activeWalletId) ?? null;

  return (
    <div
      data-testid="active-league-wallet-bar"
      className="border-b border-[#6EE7B7] bg-[#ECFDF5]"
    >
      <div className="mx-auto flex w-full max-w-[1440px] items-center justify-between gap-2 px-3 sm:px-4 lg:px-5 py-2 2xl:max-w-[1600px]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[#00985F] text-white">
            <Trophy className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
          <Link
            href={activeLeague ? `/leagues/${activeLeague.id}` : "/leagues"}
            className="min-w-0 truncate text-[13px] font-black text-[#0F172A] hover:text-[#007A4D] hover:underline"
          >
            {activeLeague ? activeLeague.name : "리그 지갑"}
          </Link>
          <span className="shrink-0 whitespace-nowrap rounded-md border border-[#6EE7B7] bg-[#FFFFFF] px-2 py-0.5 font-mono text-[12px] font-black text-[#007A4D] tabular-nums">
            {cash.toLocaleString()} P
          </span>
        </div>

        <button
          type="button"
          onClick={() => void activateWallet(null)}
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-[#6EE7B7] bg-[#FFFFFF] px-2.5 py-1 text-[12px] font-extrabold text-[#007A4D] transition hover:border-[#00985F] hover:bg-[#F6F8F7] active:scale-95"
        >
          <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>기본 지갑으로</span>
        </button>
      </div>
    </div>
  );
}
