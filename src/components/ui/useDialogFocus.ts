import { useEffect, useRef, type RefObject } from 'react';

// Nested dialogs (for example a confirmation over Projects) share one
// keyboard. Only the most recently opened surface can trap Tab or close.
const dialogs: HTMLElement[] = [];
export const hasOpenDialog = () => dialogs.length > 0;

const FOCUSABLE = 'summary, button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** Trap focus inside a modal, close on Escape, and restore the opener. */
export function useDialogFocus(ref: RefObject<HTMLElement>, onClose: () => void, active = true): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!active) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const surface = ref.current;
    if (!surface) return;
    dialogs.push(surface);
    const controls = () => [...surface.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(element =>
      !element.hasAttribute('hidden') && getComputedStyle(element).display !== 'none' &&
      (element.tagName === 'SUMMARY' || !element.closest('details:not([open])')));
    (surface.querySelector<HTMLElement>('[data-initial-focus]') ?? controls()[0])?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || dialogs[dialogs.length - 1] !== surface) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = controls();
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const wasTop = dialogs[dialogs.length - 1] === surface;
      dialogs.splice(dialogs.lastIndexOf(surface), 1);
      if (wasTop) previous?.focus();
    };
  }, [active, ref]);
}
