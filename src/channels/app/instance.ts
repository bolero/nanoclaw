/** The app channel store, shared by the adapter and the `ncl app` commands (same host process). */
import path from 'path';

import { DATA_DIR } from '../../config.js';
import { AppStore, type AppMessage } from './store.js';

let sharedStore: AppStore | null = null;

export function getAppStore(): AppStore {
  if (!sharedStore) sharedStore = new AppStore(path.join(DATA_DIR, 'app-channel'));
  return sharedStore;
}

let publisher: ((m: AppMessage) => void) | null = null;

/** Set by the running adapter: tells every paired device a message changed. */
export function setAppPublisher(fn: ((m: AppMessage) => void) | null): void {
  publisher = fn;
}

/** Tell devices a message changed (no-op while the adapter is not running). */
export function publishAppMessage(m: AppMessage): void {
  publisher?.(m);
}

type Deliver = (
  conversationId: string,
  threadId: null,
  message: { kind: 'chat'; content: unknown },
) => Promise<string | undefined>;
let deliverFn: Deliver | null = null;

/** Set by the running adapter: lets `ncl app` commands post into a conversation the way an agent reply would. */
export function setAppDeliver(fn: Deliver | null): void {
  deliverFn = fn;
}

export function appDeliver(): Deliver {
  if (!deliverFn) throw new Error('the app channel is not running');
  return deliverFn;
}

/** Test seam: point the shared store elsewhere (or reset it). */
export function setAppStoreForTests(store: AppStore | null): void {
  sharedStore = store;
}
