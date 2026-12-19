"use client";

import { BellOff, BellRing } from "lucide-react";
import { useToastStore } from "@/store/useToastStore";

/**
 * Top-center floating toast for app-wide confirmations (follow / unfollow).
 * Sits above modals (`z-[80]`) and ignores pointer input so it never blocks taps.
 */
export default function AppToastHost() {
  const toast = useToastStore((s) => s.toast);
  if (!toast) return null;

  const isSuccess = toast.tone === "success";
  return (
    <div
      role="status"
      aria-live="polite"
      className={`pointer-events-none fixed left-1/2 top-4 z-[80] w-[92%] max-w-[440px] -translate-x-1/2 transition-all duration-300 ${
        toast.visible ? "translate-y-0 scale-100 opacity-100" : "-translate-y-2 scale-95 opacity-0"
      }`}
    >
      <div
        className={`flex items-center gap-2.5 rounded-2xl border px-4 py-3 text-[12px] font-extrabold shadow-xl ${
          isSuccess
            ? "border-[#6EE7B7] bg-[#00985F] text-white"
            : "border-[#D5DDE5] bg-[#FFFFFF] text-[#0F172A]"
        }`}
      >
        {isSuccess ? (
          <BellRing className="h-4 w-4 shrink-0 text-white" />
        ) : (
          <BellOff className="h-4 w-4 shrink-0 text-[#475569]" />
        )}
        <span className="leading-snug">{toast.message}</span>
      </div>
    </div>
  );
}
