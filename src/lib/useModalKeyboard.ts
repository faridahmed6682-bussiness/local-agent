import { useEffect, useRef, type RefObject } from 'react';

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(', ');

export function collectFocusable(container: HTMLElement): HTMLElement[] {
  const raw = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return raw.filter((el) => {
    if (el.hasAttribute('disabled')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    return el.getClientRects().length > 0;
  });
}

export function resolveTrapTarget(
  focusables: HTMLElement[],
  activeElement: HTMLElement | null,
  shiftKey: boolean,
): HTMLElement | null {
  if (focusables.length === 0) return null;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const idx = activeElement ? focusables.indexOf(activeElement) : -1;
  if (idx === -1) {
    return shiftKey ? last : first;
  }
  if (shiftKey && idx === 0) {
    return last;
  }
  if (!shiftKey && idx === focusables.length - 1) {
    return first;
  }
  return null;
}

interface OpenModalEntry {
  id: number;
  dialogRef: RefObject<HTMLElement | null>;
}

const openModals: OpenModalEntry[] = [];
let nextModalId = 1;

export interface UseModalKeyboardOptions {
  dialogRef?: RefObject<HTMLElement | null>;
  fallbackFocusSelector?: string | string[];
}

export function useModalKeyboard(
  isOpen: boolean,
  onClose: () => void,
  options: UseModalKeyboardOptions = {},
): RefObject<HTMLDivElement | null> {
  const internalDialogRef = useRef<HTMLDivElement | null>(null);
  const effectiveRef = options.dialogRef ?? internalDialogRef;
  const triggerAtOpenRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const fallbackRef = useRef(options.fallbackFocusSelector);
  fallbackRef.current = options.fallbackFocusSelector;

  useEffect(() => {
    if (!isOpen) return;

    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    triggerAtOpenRef.current =
      active && active !== document.body && active !== document.documentElement ? active : null;

    const entry: OpenModalEntry = {
      id: nextModalId++,
      dialogRef: effectiveRef,
    };
    openModals.push(entry);

    const raf = window.requestAnimationFrame(() => {
      const dlg = effectiveRef.current;
      if (!dlg) return;
      const autoEl = dlg.querySelector<HTMLElement>('[data-modal-autofocus]');
      if (autoEl && autoEl.getClientRects().length > 0) {
        autoEl.focus({ preventScroll: true });
        return;
      }
      const focusables = collectFocusable(dlg);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
      } else {
        dlg.focus({ preventScroll: true });
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        if (openModals[openModals.length - 1] !== entry) return;
        const dlg = effectiveRef.current;
        if (!dlg) return;
        const focusables = collectFocusable(dlg);
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const nextTarget = resolveTrapTarget(focusables, activeEl, e.shiftKey);
        if (nextTarget) {
          e.preventDefault();
          nextTarget.focus();
        }
        return;
      }

      if (e.key === 'Escape') {
        if (openModals[openModals.length - 1] !== entry) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        onCloseRef.current();
      }
    };

    document.addEventListener('keydown', onKeyDown);

    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKeyDown);
      const idx = openModals.indexOf(entry);
      if (idx !== -1) openModals.splice(idx, 1);

      const trigger = triggerAtOpenRef.current;
      if (
        trigger &&
        trigger !== document.body &&
        trigger !== document.documentElement &&
        trigger.isConnected &&
        trigger.getClientRects().length > 0
      ) {
        trigger.focus({ preventScroll: true });
        return;
      }

      const raw = fallbackRef.current;
      if (raw) {
        const selectors = Array.isArray(raw) ? raw : [raw];
        for (const selector of selectors) {
          const fallbackEl = document.querySelector<HTMLElement>(selector);
          if (fallbackEl && fallbackEl.getClientRects().length > 0) {
            fallbackEl.focus({ preventScroll: true });
            return;
          }
        }
      }
    };
  }, [isOpen, effectiveRef]);

  return internalDialogRef;
}
