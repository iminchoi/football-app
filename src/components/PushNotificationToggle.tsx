"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { BellOff, BellRing, Loader2 } from "lucide-react";
import { useTradeStore } from "@/store/useTradeStore";
import {
  getExistingPushSubscription,
  isBrowserPushSupported,
  subscribeBrowserPush,
} from "@/lib/push/browserPush";

type PushToggleState =
  | "checking"
  | "unsupported"
  | "server-off"
  | "denied"
  | "off"
  | "on"
  | "error";

interface PushStatusResponse {
  success?: boolean;
  pushEnabled?: boolean;
  vapidPublicKey?: string | null;
  subscribed?: boolean;
}

const STATUS_TEXT: Record<PushToggleState, string> = {
  checking: "브라우저 알림 상태를 확인하는 중입니다.",
  unsupported: "이 브라우저는 푸시 알림을 지원하지 않습니다.",
  "server-off": "서버 웹 푸시 설정 대기 중입니다. 알림은 이 목록에서 확인할 수 있습니다.",
  denied: "브라우저에서 알림이 차단되어 있습니다. 사이트 설정에서 알림을 허용해 주세요.",
  off: "앱을 닫아 두어도 경기 시작 전에 이 기기로 알림을 보내 드립니다.",
  on: "이 기기로 경기 시작 알림을 보내 드립니다.",
  error: "푸시 알림 설정을 바꾸지 못했습니다. 잠시 후 다시 시도해 주세요.",
};

/**
 * Browser push switch shown in the notification center for signed-in users.
 * Turning it on registers `/sw.js`, asks for notification permission, and saves
 * the subscription; turning it off deletes it on the server and in the browser.
 */
export default function PushNotificationToggle({ userId }: { userId: string }) {
  const [state, setState] = useState<PushToggleState>("checking");
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const vapidKeyRef = useRef<string | null>(null);
  // Responses for an earlier user (sign-out or account switch mid-request) are dropped.
  const isCurrentUser = useCallback(
    () => useTradeStore.getState().user?.id === userId,
    [userId]
  );

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      if (!isBrowserPushSupported()) {
        setState("unsupported");
        return;
      }
      try {
        const existing = await getExistingPushSubscription();
        const params = new URLSearchParams({ userId });
        if (existing) params.set("endpoint", existing.endpoint);
        const res = await fetch(`/api/push/subscriptions?${params}`, { cache: "no-store" });
        const data = (await res.json()) as PushStatusResponse;
        if (cancelled || !isCurrentUser()) return;
        if (!res.ok || !data.success) {
          setState("error");
          return;
        }
        vapidKeyRef.current = data.vapidPublicKey ?? null;
        if (!data.pushEnabled || !data.vapidPublicKey) setState("server-off");
        else if (Notification.permission === "denied") setState("denied");
        else setState(existing && data.subscribed ? "on" : "off");
      } catch {
        if (!cancelled) setState("error");
      }
    };
    void check();
    return () => {
      cancelled = true;
    };
  }, [userId, isCurrentUser]);

  const turnOn = async () => {
    const vapidKey = vapidKeyRef.current;
    if (!vapidKey) return;
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      setState(permission === "denied" ? "denied" : "off");
      return;
    }
    const subscription = await subscribeBrowserPush(vapidKey);
    const res = await fetch("/api/push/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userId,
        subscription: subscription.toJSON(),
        userAgent: navigator.userAgent,
      }),
    });
    if (!isCurrentUser()) return;
    setState(res.ok ? "on" : "error");
  };

  const turnOff = async () => {
    const existing = await getExistingPushSubscription();
    if (existing) {
      const params = new URLSearchParams({ userId, endpoint: existing.endpoint });
      await fetch(`/api/push/subscriptions?${params}`, { method: "DELETE" });
      await existing.unsubscribe();
    }
    if (!isCurrentUser()) return;
    setState("off");
  };

  const handleToggle = async () => {
    if (isBusy) return;
    setIsBusy(true);
    try {
      if (state === "on") await turnOff();
      else await turnOn();
    } catch {
      if (isCurrentUser()) setState("error");
    } finally {
      setIsBusy(false);
    }
  };

  const canToggle = state === "on" || state === "off" || (state === "error" && vapidKeyRef.current !== null);
  const isOn = state === "on";

  return (
    <div className="border-b border-[#D5DDE5] px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <p className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
          {isOn ? (
            <BellRing className="h-3.5 w-3.5 text-[#007A4D]" />
          ) : (
            <BellOff className="h-3.5 w-3.5" />
          )}
          브라우저 푸시 알림
        </p>
        {canToggle ? (
          <button
            type="button"
            role="switch"
            aria-checked={isOn}
            aria-label="브라우저 푸시 알림"
            disabled={isBusy}
            onClick={() => void handleToggle()}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition disabled:cursor-wait disabled:opacity-60 ${
              isOn ? "border-[#00985F] bg-[#00985F]" : "border-[#D5DDE5] bg-[#EFF4F2]"
            }`}
          >
            <span
              className={`inline-flex h-5 w-5 items-center justify-center rounded-full bg-[#FFFFFF] shadow-sm transition-transform ${
                isOn ? "translate-x-5" : "translate-x-0.5"
              }`}
            >
              {isBusy && <Loader2 className="h-3 w-3 animate-spin text-[#475569]" />}
            </span>
          </button>
        ) : state === "checking" ? (
          <Loader2 className="h-4 w-4 animate-spin text-[#475569]" aria-hidden="true" />
        ) : null}
      </div>
      <p
        className={`mt-1.5 text-[12px] font-medium leading-relaxed ${
          state === "error" || state === "denied" ? "text-[#BE123C]" : "text-[#475569]"
        }`}
        aria-live="polite"
      >
        {STATUS_TEXT[state]}
      </p>
    </div>
  );
}
