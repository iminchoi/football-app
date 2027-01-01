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

interface OpenModal {
  close: () => void;
}

/** Every mounted modal, in the order of opening. */
const openModals: OpenModal[] = [];
/** `overflow` of the page before the first modal locked it. */
let pageOverflow = "";

// One listener for all modals: with one each, closing the top modal could make the next
// one the top while the same key press is still being delivered.
function closeTopModal(e: KeyboardEvent) {
  // While Korean text is being composed, Escape belongs to the input method.
  if (e.key === "Escape" && !e.isComposing) openModals.at(-1)?.close();
}

/** Registers a modal, and returns how to remove it in any order. */
function openModal(modal: OpenModal): () => void {
  if (openModals.length === 0) {
    pageOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", closeTopModal);
  }
  openModals.push(modal);
  return () => {
    const index = openModals.indexOf(modal);
    if (index >= 0) openModals.splice(index, 1);
    if (openModals.length > 0) return;
    window.removeEventListener("keydown", closeTopModal);
    document.body.style.overflow = pageOverflow;
  };
}

/**
 * Mounts a full-screen modal on `document.body` so `fixed` overlays escape the
 * stacking contexts of sticky/overflow-clipped docks that open them. The page cannot
 * scroll while any modal is mounted, and Escape closes only the one opened last. Renders
 * nothing during SSR and hydration (the client snapshot is only read after hydration).
 */
export default function ModalPortal({ onClose, children }: ModalPortalProps) {
  const isClient = useSyncExternalStore(
    subscribeNoop,
    () => true,
    () => false
  );

  // Callers pass inline `onClose` lambdas; reading it through a ref keeps a modal's
  // place in the stack for as long as it is mounted.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => openModal({ close: () => onCloseRef.current() }), []);

  if (!isClient) return null;
  return createPortal(children, document.body);
}
