import { describe, expect, it } from 'vitest';

import { TopicScopeRegistry } from './topics.js';

describe('TopicScopeRegistry', () => {
  it('parses APP_APNS_TOPICS and validates allowed topics', () => {
    const reg = TopicScopeRegistry.parse('com.example.argus:argus', 'com.example.relay');
    expect(reg.isAllowedTopic('com.example.relay')).toBe(true);
    expect(reg.isAllowedTopic('com.example.argus')).toBe(true);
    expect(reg.isAllowedTopic('com.example.unknown')).toBe(false);
    expect(reg.dedicatedFolder('com.example.argus')).toBe('argus');
    expect(reg.dedicatedFolder('com.example.relay')).toBeNull();
  });

  it('rejects malformed APP_APNS_TOPICS entries', () => {
    expect(() => TopicScopeRegistry.parse('bad-entry')).toThrow(/Invalid APP_APNS_TOPICS/);
    expect(() => TopicScopeRegistry.parse(':argus')).toThrow(/Invalid APP_APNS_TOPICS/);
  });

  it('scopes dedicated topic devices strictly to their folder and falls back on default devices until paired', () => {
    const reg = TopicScopeRegistry.parse('com.example.argus:argus', 'com.example.relay');

    // Dedicated device ONLY sees argus
    expect(reg.allowsConversation('com.example.argus', 'app:alex:argus', () => true)).toBe(true);
    expect(reg.allowsConversation('com.example.argus', 'app:alex', () => true)).toBe(false);
    expect(reg.allowsConversation('com.example.argus', 'app:family', () => true)).toBe(false);

    // Default device keeps seeing argus when no active dedicated device exists (no alert blackout)
    expect(reg.allowsConversation(null, 'app:alex:argus', () => false)).toBe(true);
    expect(reg.allowsConversation('com.example.relay', 'app:alex:argus', () => false)).toBe(true);

    // Default device hides argus once an active dedicated device exists
    expect(reg.allowsConversation(null, 'app:alex:argus', (t) => t === 'com.example.argus')).toBe(false);
    expect(reg.allowsConversation('com.example.relay', 'app:alex:argus', (t) => t === 'com.example.argus')).toBe(false);
    expect(reg.allowsConversation('com.example.relay', 'app:alex', (t) => t === 'com.example.argus')).toBe(true);
    expect(reg.allowsConversation('com.example.relay', 'app:family', (t) => t === 'com.example.argus')).toBe(true);
  });
});
