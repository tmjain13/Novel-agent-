export interface BrowserCapabilities {
  indexedDB: boolean;
  localStorage: boolean;
  storageManager: boolean;
  persistentStorageApi: boolean;
  clipboardAsync: boolean;
  blobDownload: boolean;
  serviceWorker: boolean;
  resizeObserver: boolean;
  intersectionObserver: boolean;
  abortController: boolean;
  readableStream: boolean;
  visualViewport: boolean;
  fileSystemAccessSave: boolean;
  webShare: boolean;
}

export function detectBrowserCapabilities(): BrowserCapabilities {
  let hasLocalStorage = false;
  try {
    hasLocalStorage = typeof localStorage !== 'undefined';
  } catch {
    hasLocalStorage = false;
  }

  return {
    indexedDB: typeof indexedDB !== 'undefined',
    localStorage: hasLocalStorage,
    storageManager: typeof navigator !== 'undefined' && Boolean(navigator.storage),
    persistentStorageApi:
      typeof navigator !== 'undefined' &&
      Boolean(
        navigator.storage &&
          typeof navigator.storage.persist === 'function' &&
          typeof navigator.storage.persisted === 'function'
      ),
    clipboardAsync:
      typeof navigator !== 'undefined' &&
      Boolean(navigator.clipboard && typeof navigator.clipboard.writeText === 'function'),
    blobDownload:
      typeof Blob !== 'undefined' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function',
    serviceWorker: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    resizeObserver: typeof ResizeObserver !== 'undefined',
    intersectionObserver: typeof IntersectionObserver !== 'undefined',
    abortController: typeof AbortController !== 'undefined',
    readableStream: typeof ReadableStream !== 'undefined',
    visualViewport: typeof window !== 'undefined' && Boolean(window.visualViewport),
    fileSystemAccessSave:
      typeof window !== 'undefined' &&
      typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function',
    webShare: typeof navigator !== 'undefined' && typeof navigator.share === 'function',
  };
}

/**
 * Safely copies plain text across desktop/mobile browsers without unhandled promise rejections.
 * Falls back to temporary textarea selection when Clipboard API is blocked or unavailable.
 */
export async function copyTextSafely(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to execCommand copy below (e.g. non-secure context or unfocused dialog)
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);

  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  } catch {
    return false;
  } finally {
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
  }
}

/**
 * Allows only explicit http/https URLs for clickable research/source citations.
 * Rejects javascript:, data:, vbscript:, file:, and malformed URLs.
 */
export function sanitizeExternalUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Zero-allocation word counter matching `text.trim().split(/\s+/).length`
 * for fast live keystroke updates on 100k+ character manuscripts.
 */
export function countWordsFast(text: string): number {
  let words = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isWhitespace =
      code === 32 ||
      code === 9 ||
      code === 10 ||
      code === 13 ||
      code === 11 ||
      code === 12 ||
      code === 160 ||
      (code >= 0x2000 && code <= 0x200b) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000 ||
      code === 0xfeff;
    if (isWhitespace) {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      words += 1;
    }
  }
  return words;
}
