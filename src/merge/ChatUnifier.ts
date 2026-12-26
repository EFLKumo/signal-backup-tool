import { clone, create } from "@bufbuild/protobuf";
import { Array as EffectArray } from "effect";

import type { BackupSource } from "../domain/BackupTypes.js";
import type { Chat, ChatStyle } from "../proto/gen/Backups_pb.js";
import { ChatSchema, ChatStyle_AutomaticBubbleColorSchema } from "../proto/gen/Backups_pb.js";

export interface UnifiedChatsResult {
  readonly chats: ReadonlyArray<Chat>;
  readonly chatIdMapBySource: ReadonlyMap<number, ReadonlyMap<bigint, bigint>>;
  readonly chatRecipientByChatId: ReadonlyMap<bigint, bigint>;
  readonly totalInputChats: number;
}

export interface RemapChatStyleInput {
  readonly style: ChatStyle | undefined;
  readonly colorIdMap: ReadonlyMap<bigint, bigint> | undefined;
}

export const remapChatStyle = ({ colorIdMap, style }: RemapChatStyleInput): void => {
  if (style === undefined) {
    return;
  }
  if (style.bubbleColor.case === "customColorId") {
    const mapped = colorIdMap?.get(style.bubbleColor.value);
    if (mapped !== undefined) {
      style.bubbleColor = { case: "customColorId", value: mapped };
    } else {
      style.bubbleColor = {
        case: "autoBubbleColor",
        value: create(ChatStyle_AutomaticBubbleColorSchema, {}),
      };
    }
  }
};

export interface UnifyChatsInput {
  readonly orderedSources: ReadonlyArray<BackupSource>;
  readonly recipientIdMapBySource: ReadonlyMap<number, ReadonlyMap<bigint, bigint>>;
  readonly colorIdMapBySource: ReadonlyMap<number, ReadonlyMap<bigint, bigint>>;
}

export const unifyChats = ({
  colorIdMapBySource,
  orderedSources,
  recipientIdMapBySource,
}: UnifyChatsInput): UnifiedChatsResult => {
  const chatIdMapBySource = new Map<number, Map<bigint, bigint>>();
  for (const source of orderedSources) {
    chatIdMapBySource.set(source.index, new Map<bigint, bigint>());
  }

  let totalInputChats = 0;

  interface ChatRecord {
    readonly unifiedRecipientId: bigint;
    readonly priority: number;
    readonly chat: Chat;
    readonly refs: Array<{ readonly sourceIndex: number; readonly oldChatId: bigint }>;
    originalPinnedOrder: number | undefined;
    pinnedPriority: number;
  }

  const byRecipient = new Map<bigint, ChatRecord>();

  for (let priority = 0; priority < orderedSources.length; priority++) {
    const source = orderedSources[priority];
    if (source === undefined) {
      continue;
    }
    const recMap = recipientIdMapBySource.get(source.index);
    const colorMap = colorIdMapBySource.get(source.index);

    for (const frame of source.frames) {
      if (frame.item.case !== "chat") {
        continue;
      }
      totalInputChats += 1;
      const rawChat = frame.item.value;
      const unifiedRecipientId = recMap?.get(rawChat.recipientId);
      if (unifiedRecipientId === undefined) {
        continue;
      }

      const existing = byRecipient.get(unifiedRecipientId);
      if (existing === undefined) {
        const cloned = clone(ChatSchema, rawChat);
        cloned.recipientId = unifiedRecipientId;
        remapChatStyle({ style: cloned.style, colorIdMap: colorMap });
        byRecipient.set(unifiedRecipientId, {
          unifiedRecipientId,
          priority,
          chat: cloned,
          refs: [{ sourceIndex: source.index, oldChatId: rawChat.id }],
          originalPinnedOrder: rawChat.pinnedOrder,
          pinnedPriority: priority,
        });
      } else {
        existing.refs.push({ sourceIndex: source.index, oldChatId: rawChat.id });
        // Fill in unset optional fields from lower-priority backups
        if (existing.chat.style === undefined && rawChat.style !== undefined) {
          const clonedIncoming = clone(ChatSchema, rawChat);
          remapChatStyle({ style: clonedIncoming.style, colorIdMap: colorMap });
          existing.chat.style = clonedIncoming.style;
        }
        if (
          existing.chat.expirationTimerMs === undefined &&
          rawChat.expirationTimerMs !== undefined
        ) {
          existing.chat.expirationTimerMs = rawChat.expirationTimerMs;
          existing.chat.expireTimerVersion = rawChat.expireTimerVersion;
        }
        if (existing.chat.muteUntilMs === undefined && rawChat.muteUntilMs !== undefined) {
          existing.chat.muteUntilMs = rawChat.muteUntilMs;
        }
        if (
          existing.chat.notifyForCallsIfMuted === undefined &&
          rawChat.notifyForCallsIfMuted !== undefined
        ) {
          existing.chat.notifyForCallsIfMuted = rawChat.notifyForCallsIfMuted;
        }
        if (
          existing.chat.notifyForMentionsIfMuted === undefined &&
          rawChat.notifyForMentionsIfMuted !== undefined
        ) {
          existing.chat.notifyForMentionsIfMuted = rawChat.notifyForMentionsIfMuted;
        }
        if (
          existing.chat.notifyForRepliesIfMuted === undefined &&
          rawChat.notifyForRepliesIfMuted !== undefined
        ) {
          existing.chat.notifyForRepliesIfMuted = rawChat.notifyForRepliesIfMuted;
        }
        if (
          existing.chat.showUnreadReminders === undefined &&
          rawChat.showUnreadReminders !== undefined
        ) {
          existing.chat.showUnreadReminders = rawChat.showUnreadReminders;
        }
      }
    }
  }

  // Normalize pinnedOrder across all chats so every pinned chat has a unique ascending order >= 1
  const pinnedRecords = EffectArray.filter(
    Array.from(byRecipient.values()),
    (rec) => rec.originalPinnedOrder !== undefined && rec.originalPinnedOrder > 0,
  ).sort((a, b) => {
    if (a.pinnedPriority !== b.pinnedPriority) {
      return a.pinnedPriority - b.pinnedPriority;
    }
    const orderA = a.originalPinnedOrder ?? Number.MAX_SAFE_INTEGER;
    const orderB = b.originalPinnedOrder ?? Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) {
      return orderA - orderB;
    }
    return a.unifiedRecipientId < b.unifiedRecipientId ? -1 : 1;
  });

  for (const rec of byRecipient.values()) {
    rec.chat.pinnedOrder = undefined;
  }
  for (let i = 0; i < pinnedRecords.length; i++) {
    const rec = pinnedRecords[i];
    if (rec !== undefined) {
      rec.chat.pinnedOrder = i + 1;
    }
  }

  // Assign deterministic sequential chat IDs
  const sortedRecords = Array.from(byRecipient.values()).sort((a, b) =>
    a.unifiedRecipientId < b.unifiedRecipientId ? -1 : 1,
  );

  const chats: Array<Chat> = [];
  const chatRecipientByChatId = new Map<bigint, bigint>();
  let nextChatId = 1n;

  for (const rec of sortedRecords) {
    const newChatId = nextChatId;
    nextChatId += 1n;
    rec.chat.id = newChatId;
    chatRecipientByChatId.set(newChatId, rec.unifiedRecipientId);
    for (const ref of rec.refs) {
      chatIdMapBySource.get(ref.sourceIndex)?.set(ref.oldChatId, newChatId);
    }
    chats.push(rec.chat);
  }

  return {
    chats,
    chatIdMapBySource,
    chatRecipientByChatId,
    totalInputChats,
  };
};
