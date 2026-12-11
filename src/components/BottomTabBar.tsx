"use client";

import React from "react";
import { CalendarDays, Briefcase, LineChart, Users } from "lucide-react";
import { BottomTab } from "@/types";
import { useTradeStore } from "@/store/useTradeStore";

export default function BottomTabBar() {
  const activeTab = useTradeStore((s) => s.activeTab);
  const setActiveTab = useTradeStore((s) => s.setActiveTab);
  const totalHoldingsQty = useTradeStore((s) =>
    s.user
      ? Object.values(s.holdings).reduce((sum, h) => sum + h.quantity, 0)
      : 0
  );
  const squadFeedsCount = useTradeStore((s) => s.squadFeeds.length);

  const tabs: {
    key: BottomTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: number;
  }[] = [
    {
      key: "MATCHES",
      label: "경기",
      icon: CalendarDays,
    },
    {
      key: "MARKET",
      label: "시세/차트",
      icon: LineChart,
    },
    {
      key: "SQUAD",
      label: "스쿼드",
      icon: Users,
      badge: squadFeedsCount > 0 ? squadFeedsCount : undefined,
    },
    {
      key: "PORTFOLIO",
      label: "포트폴리오",
      icon: Briefcase,
      badge: totalHoldingsQty > 0 ? totalHoldingsQty : undefined,
    },
  ];

  return (
    <nav className="lg:hidden fixed inset-x-0 bottom-0 z-30 w-full border-t border-[#D5DDE5] bg-[#FFFFFF]/95 backdrop-blur-sm">
      <div className="mx-auto grid h-16 w-full max-w-[640px] grid-cols-4">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => setActiveTab(tab.key)}
              className={`relative flex flex-col items-center justify-center gap-1 transition-colors ${
                isActive
                  ? "text-[#00985F] font-extrabold"
                  : "text-[#475569] font-semibold hover:text-[#0F172A]"
              }`}
            >
              {isActive && (
                <span className="absolute top-0 h-0.5 w-10 rounded-full bg-[#00985F]" />
              )}
              <div className="relative">
                <Icon className="h-5 w-5" />
                {tab.badge !== undefined && (
                  <span className="absolute -right-3.5 -top-1.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#00985F] px-1 text-[10px] font-black text-white tabular-nums shadow-sm">
                    {tab.badge}
                  </span>
                )}
              </div>
              <span className="text-[12px]">{tab.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
