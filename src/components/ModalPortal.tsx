"use client";

import {
  useEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

interface ModalPortalProps {
  onClose: () => void;
  children: ReactNode;
}

const subscribeNoop = () => () => {};

/**
 * Mounts a full-screen modal on `document.body` so `fixed` overlays escape the
 * stacking contexts of sticky/overflow-clipped docks that open them. While
 * mounted it locks page scroll and closes on Escape. Renders nothing during
 * SSR and hydration (the client snapshot is only read after hydration).
 */
export default function ModalPortal({ onClose, children }: ModalPortalProps) {
  const isClient = useSyncExternalStore(
    subscribeNoop,
    () => true,
    () => false
  );

  // Callers pass inline `onClose` lambdas; reading it through a ref keeps the
  // lock/listener effect mount-scoped so stacked modals restore overflow in order.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  if (!isClient) return null;
  return createPortal(children, document.body);
}
