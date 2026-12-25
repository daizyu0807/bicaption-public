import { restoreClipboard, snapshotClipboard, type ClipboardLike } from './dictation-clipboard.js';
import type { DictationOutputAction } from './types.js';

export type PasteBlockReason = 'accessibility_denied' | 'target_changed' | 'focus_unavailable';

export interface DictationOutputDeps {
  clipboard: ClipboardLike;
  /** Accessibility permission and focus checks; run before the clipboard is touched. */
  checkPasteAllowed(): Promise<{ ok: true } | { ok: false; reason: PasteBlockReason }>;
  /** Sends Cmd+V. Resolves true when the shortcut was sent, which does not prove the text was inserted. */
  sendPasteShortcut(): Promise<boolean>;
  describeFallback(reason: PasteBlockReason | 'paste_failed' | 'stale_session'): Promise<string>;
  sleep(ms: number): Promise<void>;
  trace(message: string): void;
}

export interface DictationOutputResult {
  /** `cancelled`: the user dropped the take, and neither the clipboard nor the target app was touched. */
  status: 'copied' | 'pasted' | 'fallback' | 'cancelled';
  detail?: string;
}

/** Time the target app gets to read the clipboard before the original content is put back. */
export const PASTE_SETTLE_MS = 350;

/**
 * Deliver the dictated text. The result always stays retrievable: the clipboard is only rewritten after the
 * paste checks pass, a failed paste leaves the text on the clipboard, and `paste` (as opposed to
 * `copy-and-paste`) puts the original clipboard back once the shortcut has been sent and the clipboard still
 * holds our text. `pasted` means the shortcut was sent, not that the field accepted the text.
 */
export async function deliverDictationOutput(
  deps: DictationOutputDeps,
  action: DictationOutputAction,
  text: string,
  options: { stale?: boolean; isCancelled?: () => boolean } = {},
): Promise<DictationOutputResult> {
  const { clipboard } = deps;
  // The log gets a reason code only: the fallback detail shown to the user names windows and apps.
  const done = (status: DictationOutputResult['status'], reason?: string) =>
    deps.trace(`dictation output action=${action} status=${status}${reason ? ` reason=${reason}` : ''}`);
  if (action === 'copy') {
    clipboard.writeText(text);
    done('copied');
    return { status: 'copied' };
  }
  if (options.stale) {
    clipboard.writeText(text);
    done('fallback', 'stale_session');
    return { status: 'fallback', detail: await deps.describeFallback('stale_session') };
  }
  const allowed = await deps.checkPasteAllowed();
  // The focus checks above take a while, long enough for the user to press the X.
  if (options.isCancelled?.()) {
    done('cancelled');
    return { status: 'cancelled' };
  }
  if (!allowed.ok) {
    deps.trace(`dictation paste_blocked reason=${allowed.reason}`);
    clipboard.writeText(text);
    done('fallback', allowed.reason);
    return { status: 'fallback', detail: await deps.describeFallback(allowed.reason) };
  }
  const snapshot = action === 'paste' ? snapshotClipboard(clipboard) : null;
  clipboard.writeText(text);
  const sent = await deps.sendPasteShortcut();
  if (!sent) {
    done('fallback', 'paste_failed');
    return { status: 'fallback', detail: await deps.describeFallback('paste_failed') };
  }
  if (snapshot) {
    await deps.sleep(PASTE_SETTLE_MS);
    deps.trace(`dictation clipboard_restore result=${restoreClipboard(clipboard, snapshot, text)}`);
  }
  done('pasted');
  return { status: 'pasted', detail: 'Paste shortcut sent to foreground app.' };
}
