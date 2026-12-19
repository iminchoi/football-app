import { create } from "zustand";

/** `success` confirms a completed action (green); `neutral` reports a reversal. */
export type AppToastTone = "success" | "neutral";

export interface AppToast {
  id: number;
  message: string;
  tone: AppToastTone;
  /** False during the fade-out before the toast is removed. */
  visible: boolean;
}

interface ToastState {
  toast: AppToast | null;
  showToast: (message: string, tone: AppToastTone) => void;
}

/** Visible time and fade-out length, matching the order-fill toast in `TradeBottomSheet`. */
const TOAST_VISIBLE_MS = 2200;
const TOAST_REMOVE_MS = 2600;

let hideTimer: ReturnType<typeof setTimeout> | null = null;
let removeTimer: ReturnType<typeof setTimeout> | null = null;
let nextToastId = 1;

/**
 * App-wide transient toast, kept outside the persisted trade store. A new toast
 * replaces the current one and restarts its timers.
 */
export const useToastStore = create<ToastState>()((set) => ({
  toast: null,
  showToast: (message, tone) => {
    if (hideTimer) clearTimeout(hideTimer);
    if (removeTimer) clearTimeout(removeTimer);
    const id = nextToastId++;
    set({ toast: { id, message, tone, visible: true } });
    hideTimer = setTimeout(() => {
      set((s) => (s.toast?.id === id ? { toast: { ...s.toast, visible: false } } : s));
    }, TOAST_VISIBLE_MS);
    removeTimer = setTimeout(() => {
      set((s) => (s.toast?.id === id ? { toast: null } : s));
    }, TOAST_REMOVE_MS);
  },
}));
