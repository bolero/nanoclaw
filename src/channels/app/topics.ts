/**
 * Server-derived per-app conversation scoping via APNs bundle topics.
 *
 * Config: APP_APNS_TOPICS="com.example.ops:argus" (comma-separated `<topic>:<agentFolder>` pairs).
 *
 * Rules:
 *  - A device paired on a dedicated topic (e.g. `com.example.ops` → `argus`) ONLY sees,
 *    syncs, streams, and receives pushes/badges for `app:<handle>:argus`.
 *  - A default-topic device (e.g. Relay) sees all conversations EXCEPT any dedicated folder
 *    for which the user already has at least one active (non-revoked, push-registered) device
 *    on that dedicated topic. Until that dedicated app is paired, default devices keep seeing
 *    and receiving pushes for the folder (no alert blackout).
 */
import { parseConversationId } from './ids.js';

export class TopicScopeRegistry {
  /** topic → dedicated agent folder */
  private readonly topicToFolder = new Map<string, string>();
  /** agent folder → dedicated topic */
  private readonly folderToTopic = new Map<string, string>();

  constructor(
    readonly defaultTopic: string | null = null,
    entries: Array<[string, string]> = [],
  ) {
    for (const [topic, folder] of entries) {
      this.topicToFolder.set(topic, folder);
      this.folderToTopic.set(folder, topic);
    }
  }

  static parse(raw: string | undefined, defaultTopic: string | null = null): TopicScopeRegistry {
    const entries: Array<[string, string]> = [];
    for (const part of (raw ?? '').split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const sep = trimmed.indexOf(':');
      if (sep <= 0 || sep === trimmed.length - 1) {
        throw new Error(`Invalid APP_APNS_TOPICS entry ${JSON.stringify(trimmed)}: expected "<topic>:<folder>"`);
      }
      const topic = trimmed.slice(0, sep).trim();
      const folder = trimmed.slice(sep + 1).trim();
      if (!/^[A-Za-z0-9._-]{3,128}$/.test(topic) || !/^[A-Za-z0-9_-]{1,64}$/.test(folder)) {
        throw new Error(`Invalid APP_APNS_TOPICS entry ${JSON.stringify(trimmed)}`);
      }
      entries.push([topic, folder]);
    }
    return new TopicScopeRegistry(defaultTopic, entries);
  }

  /** True when `topic` is allowed to be registered via PUT /v1/devices/me/push. */
  isAllowedTopic(topic: string): boolean {
    if (this.defaultTopic && topic === this.defaultTopic) return true;
    return this.topicToFolder.has(topic);
  }

  /** Dedicated agent folder for a device's APNs topic, or null for the default app. */
  dedicatedFolder(topic: string | null | undefined): string | null {
    if (!topic) return null;
    return this.topicToFolder.get(topic) ?? null;
  }

  /** Dedicated topic configured for an agent folder, or null if none. */
  topicForFolder(folder: string): string | null {
    return this.folderToTopic.get(folder) ?? null;
  }

  /**
   * Whether a device may see / receive events & pushes for `conversationId`.
   * `hasActiveTopicDevice(topic)` reports whether the user has at least one active
   * device registered on that dedicated topic.
   */
  allowsConversation(
    deviceTopic: string | null | undefined,
    conversationId: string,
    hasActiveTopicDevice: (topic: string) => boolean,
  ): boolean {
    const convFolder = parseConversationId(conversationId)?.folder ?? null;
    const ownFolder = this.dedicatedFolder(deviceTopic);
    if (ownFolder) {
      return convFolder === ownFolder;
    }
    if (convFolder) {
      const dedicatedTopic = this.folderToTopic.get(convFolder);
      if (dedicatedTopic && hasActiveTopicDevice(dedicatedTopic)) {
        return false;
      }
    }
    return true;
  }
}
