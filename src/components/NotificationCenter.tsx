"use client";

import React, { useEffect, useRef, useState } from "react";
import { Bell, CheckCheck } from "lucide-react";
import { useTradeStore } from "@/store/useTradeStore";
import { NOTIFY_MINUTES_OPTIONS, type NotifyMinutesBefore } from "@/lib/follow";
import PushNotificationToggle from "@/components/PushNotificationToggle";

interface NotificationCenterProps {
  onOpenAuthModal: () => void;
}

const NOTIFY_LABELS: Record<NotifyMinutesBefore, string> = {
  10: "10분 전",
  30: "30분 전",
  60: "1시간 전",
};

const KST_DATE_TIME = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatSentAt(iso: string, nowMs: number): string {
  const sentMs = Date.parse(iso);
  if (!Number.isFinite(sentMs)) return "";
  const diffMin = Math.floor((nowMs - sentMs) / 60_000);
  if (diffMin < 1) return "방금 전";
  if (diffMin < 60) return `${diffMin}분 전`;
  if (diffMin < 24 * 60) return `${Math.floor(diffMin / 60)}시간 전`;
  return KST_DATE_TIME.format(sentMs);
}

/** Header bell with unread badge and a dropdown for reminder timing and the notification list. */
export default function NotificationCenter({ onOpenAuthModal }: NotificationCenterProps) {
  const user = useTradeStore((s) => s.user);
  const followCount = useTradeStore((s) => s.follows.length);
  const defaultNotifyMinutes = useTradeStore((s) => s.defaultNotifyMinutes);
  const setDefaultNotifyMinutes = useTradeStore((s) => s.setDefaultNotifyMinutes);
  const notifications = useTradeStore((s) => s.notifications);
  const storeUnreadCount = useTradeStore((s) => s.unreadNotificationCount);
  const hydrateNotificationsFromServer = useTradeStore(
    (s) => s.hydrateNotificationsFromServer
  );
  const markNotificationsRead = useTradeStore((s) => s.markNotificationsRead);

  const [isOpen, setIsOpen] = useState<boolean>(false);
  const [openedAtMs, setOpenedAtMs] = useState<number>(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const unreadCount = user ? storeUnreadCount : 0;

  useEffect(() => {
    if (!isOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [isOpen]);

  const handleToggle = () => {
    if (isOpen) {
      setIsOpen(false);
      return;
    }
    setOpenedAtMs(Date.now());
    setIsOpen(true);
    if (user) void hydrateNotificationsFromServer();
  };

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={handleToggle}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-label={unreadCount > 0 ? `알림, 읽지 않은 알림 ${unreadCount}개` : "알림"}
        title="알림"
        className={`relative inline-flex h-9 w-9 items-center justify-center rounded-xl border bg-[#FFFFFF] transition active:scale-95 ${
          isOpen
            ? "border-[#00985F] text-[#0F172A]"
            : "border-[#D5DDE5] text-[#475569] hover:border-[#00985F] hover:text-[#0F172A]"
        }`}
      >
        <Bell className="h-4 w-4" />
        {unreadCount > 0 && (
          <span className="absolute -right-1.5 -top-1.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[#E11D48] px-1 text-[12px] font-black leading-none text-white tabular-nums">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {isOpen && (
        <div
          role="dialog"
          aria-label="알림 센터"
          className="fixed left-3 right-3 top-[68px] z-50 overflow-hidden rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] shadow-xl sm:absolute sm:left-auto sm:right-0 sm:top-12 sm:w-[360px]"
        >
          <div className="flex items-center justify-between border-b border-[#D5DDE5] bg-[#EFF4F2] px-4 py-3">
            <h2 className="text-[14px] font-black text-[#0F172A]">알림</h2>
            {user && (
              <button
                type="button"
                onClick={() => void markNotificationsRead("ALL")}
                disabled={unreadCount === 0}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-extrabold text-[#007A4D] transition hover:bg-[#FFFFFF] disabled:cursor-not-allowed disabled:text-[#475569] disabled:opacity-60 disabled:hover:bg-transparent"
              >
                <CheckCheck className="h-3.5 w-3.5" />
                모두 읽음
              </button>
            )}
          </div>

          <div className="border-b border-[#D5DDE5] px-4 py-3">
            <p className="text-[12px] font-bold text-[#475569]">경기 시작 알림 시점</p>
            <div
              role="group"
              aria-label="경기 시작 알림 시점"
              className="mt-2 grid grid-cols-3 gap-1 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] p-1"
            >
              {NOTIFY_MINUTES_OPTIONS.map((minutes) => {
                const isActive = minutes === defaultNotifyMinutes;
                return (
                  <button
                    key={minutes}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => setDefaultNotifyMinutes(minutes)}
                    className={`whitespace-nowrap rounded-lg py-1.5 text-[12px] font-extrabold transition ${
                      isActive
                        ? "bg-[#FFFFFF] text-[#007A4D] shadow-sm"
                        : "text-[#475569] hover:text-[#0F172A]"
                    }`}
                  >
                    {NOTIFY_LABELS[minutes]}
                  </button>
                );
              })}
            </div>
            <p className="mt-2 text-[12px] font-medium leading-relaxed text-[#475569]">
              {followCount > 0
                ? `팔로우 ${followCount}개와 관련된 경기를 시작 ${NOTIFY_LABELS[defaultNotifyMinutes]}에 알려드립니다.`
                : "리그·팀·선수를 팔로우하면 경기 시작 전에 알려드립니다."}
            </p>
          </div>

          {user && <PushNotificationToggle userId={user.id} />}

          <div className="max-h-[min(60vh,360px)] overflow-y-auto">
            {!user ? (
              <div className="px-5 py-6 text-center">
                <p className="text-[13px] font-semibold text-[#475569]">
                  로그인하면 팔로우한 경기 알림을 받을 수 있습니다.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setIsOpen(false);
                    onOpenAuthModal();
                  }}
                  className="mt-3 rounded-xl bg-[#00985F] px-4 py-2 text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D]"
                >
                  로그인하기
                </button>
              </div>
            ) : notifications.length === 0 ? (
              <p className="px-5 py-6 text-center text-[13px] font-semibold text-[#475569]">
                아직 받은 알림이 없습니다.
              </p>
            ) : (
              <ul className="divide-y divide-[#EFF4F2]">
                {notifications.map((n) => {
                  const isUnread = n.readAt === null;
                  return (
                    <li key={n.id}>
                      <button
                        type="button"
                        onClick={() => {
                          if (isUnread) void markNotificationsRead([n.id]);
                        }}
                        className="flex w-full items-start gap-2.5 px-4 py-3 text-left transition hover:bg-[#F6F8F7]"
                      >
                        <span
                          aria-hidden="true"
                          className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
                            isUnread ? "bg-[#00985F]" : "bg-transparent"
                          }`}
                        />
                        <span className="min-w-0 flex-1">
                          <span
                            className={`block text-[13px] text-[#0F172A] ${
                              isUnread ? "font-extrabold" : "font-semibold"
                            }`}
                          >
                            {n.title}
                          </span>
                          <span className="mt-0.5 block text-[12px] font-medium leading-relaxed text-[#475569]">
                            {n.body}
                          </span>
                          <span className="mt-1 block text-[12px] font-semibold text-[#475569] tabular-nums">
                            {formatSentAt(n.sentAt, openedAtMs)}
                            {isUnread && <span className="sr-only"> · 읽지 않음</span>}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
