// R2 S05 M-B — shared keyboard handling for the portaled header modals
// (Deploy / GitHub connect / Firebase connect / PWA install guide) and
// the Settings / Firebase / GitHub-sync dialogs.
//
// Before this hook, no dialog in src handled Escape, none moved focus
// into the dialog on open, and focus stayed on the trigger button —
// which, on a phone, lives inside the More menu that closes
// (display: none) the moment the dialog opens, stranding keyboard
// focus on a hidden element.
//
// The hook:
//   * moves focus into the dialog on open (the element marked
//     data-modal-autofocus, else the first focusable control, else the
//     dialog itself),
//   * closes on Escape (document-level listener, so it works even when
//     focus is outside the dialog),
//   * returns focus on close to the trigger that opened it — or, when
//     that trigger is hidden by then (the closed More menu), to the
//     fallback control (the More button) when one is given.
//
// Usage: const { dialogRef, triggerRef } = useModalKeyboard(open, onClose, { fallbackFocusSelector });
// Attach dialogRef to the dialog container, triggerRef to the button
// that opens it, and mark the dialog's close button data-modal-autofocus.
import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

export interface ModalKeyboardOptions {
  /** Selector for a visible control to focus when the trigger is hidden
   * at close time (e.g. the phone More-menu button, when the trigger
   * lives inside the now-closed menu). */
  fallbackFocusSelector?: string;
}

export function useModalKeyboard(
  open: boolean,
  onClose: () => void,
  options?: ModalKeyboardOptions,
): {
  dialogRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
} {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const triggerAtOpenRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const fallbackSelectorRef = useRef(options?.fallbackFocusSelector);

  useEffect(() => {
    onCloseRef.current = onClose;
    fallbackSelectorRef.current = options?.fallbackFocusSelector;
  });

  useEffect(() => {
    if (!open) return;
    // The trigger is whatever had focus when the dialog opened (the
    // trigger button, when the click/keyboard activation focused it);
    // triggerRef wins when it was attached to the opening button —
    // Safari does not focus buttons on mouse click, so the ref is the
    // reliable capture there.
    triggerAtOpenRef.current = triggerRef.current ?? (document.activeElement as HTMLElement | null);
    const dialog = dialogRef.current;
    if (dialog) {
      const target =
        dialog.querySelector<HTMLElement>('[data-modal-autofocus]') ??
        dialog.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      (target ?? dialog).focus();
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      // Focus return: the trigger may be hidden by now (the phone More
      // menu closes when the dialog opens), so only focus it when it is
      // still laid out; otherwise fall back to the given control.
      const trigger = triggerAtOpenRef.current;
      if (trigger && document.contains(trigger) && trigger.getClientRects().length > 0) {
        trigger.focus();
        return;
      }
      const selector = fallbackSelectorRef.current;
      if (selector) {
        const fallback = document.querySelector<HTMLElement>(selector);
        if (fallback && fallback.getClientRects().length > 0) fallback.focus();
      }
    };
  }, [open ]);

  return { dialogRef, triggerRef };
}
