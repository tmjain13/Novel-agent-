import { useEffect, RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false;
    // Skip elements inside display:none containers (note: in jsdom offsetParent is null, so check inline/computed style too)
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  });
}

export function resolveFocusTrapTarget<T>(
  focusables: T[],
  active: unknown,
  container: T,
  shiftKey: boolean
): T | null {
  if (focusables.length === 0) {
    return container;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];

  const isInside = focusables.some((el) => el === active) || active === container;
  if (!active || !isInside) {
    return shiftKey ? last : first;
  }
  if (shiftKey) {
    if (active === first || active === container) {
      return last;
    }
    return null;
  }
  if (active === last) {
    return first;
  }
  return null;
}

/**
 * Traps Tab/Shift+Tab focus inside an open modal or drawer, moves initial focus in,
 * and restores focus to the triggering element upon dismissal.
 */
export function useDialogAccessibility(
  isOpen: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onEscape?: () => void
): void {
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const moveFocusIntoDialog = () => {
      const container = containerRef.current;
      if (!container) return;
      if (container.contains(document.activeElement)) return;
      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0].focus();
      } else {
        if (!container.hasAttribute('tabindex')) {
          container.setAttribute('tabindex', '-1');
        }
        container.focus();
      }
    };

    const rafId =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(moveFocusIntoDialog)
        : window.setTimeout(moveFocusIntoDialog, 0);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && onEscape) {
        e.stopPropagation();
        onEscape();
        return;
      }
      if (e.key !== 'Tab') return;

      const container = containerRef.current;
      if (!container) return;
      const focusables = getFocusableElements(container);
      const active = document.activeElement as HTMLElement | null;
      const insideContainer = Boolean(active && container.contains(active));
      const nextTarget =
        focusables.length === 0
          ? container
          : !active || !insideContainer
          ? e.shiftKey
            ? focusables[focusables.length - 1]
            : focusables[0]
          : resolveFocusTrapTarget(focusables, active, container, e.shiftKey);

      if (nextTarget) {
        e.preventDefault();
        nextTarget.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      } else {
        clearTimeout(rafId);
      }
      document.removeEventListener('keydown', handleKeyDown);
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, [isOpen, containerRef, onEscape]);
}
