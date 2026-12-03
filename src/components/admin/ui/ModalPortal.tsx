"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

interface Props {
  children: React.ReactNode;
  onClose?: () => void;
}

const emptySubscribe = () => () => {};
// Tracks active ModalPortal stack so Escape only closes the topmost modal instead of dismissing underlying drawers.
const modalStack: Array<{ id: symbol; onClose?: () => void }> = [];

/**
 * Renders modal content directly into document.body using a React Portal.
 * This guarantees that `position: fixed` is relative to the viewport, never
 * trapped inside `<main>` or affected by CSS transforms, overflow, or z-index stacking.
 * Also locks body scroll while open and handles the Escape key.
 */
export default function ModalPortal({ children, onClose }: Props) {
  const isClient = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!isClient) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const id = Symbol("modal");
    const entry = { id, onClose: () => onCloseRef.current?.() };
    modalStack.push(entry);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector('[role="alertdialog"]')) return;
      const top = modalStack[modalStack.length - 1];
      if (top?.id === id && onCloseRef.current) {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
      const idx = modalStack.findIndex((m) => m.id === id);
      if (idx !== -1) modalStack.splice(idx, 1);
    };
  }, [isClient]);

  if (!isClient || typeof document === "undefined") return null;

  return createPortal(children, document.body);
}
