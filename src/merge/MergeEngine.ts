import { create } from "@bufbuild/protobuf";
import { Array as EffectArray, Effect } from "effect";

import {
  BACKUP_PROTO_VERSION,
  type BackupSource,
  type MergeOptions,
} from "../domain/BackupTypes.js";
import { collectReferencedLocalMediaNames } from "../domain/FilePointers.js";
import { computeBackupStats } from "../domain/Stats.js";
import { BackupMergeError } from "../errors.js";
import type { BackupInfo, Frame } from "../proto/gen/Backups_pb.js";
import { BackupInfoSchema, FrameSchema } from "../proto/gen/Backups_pb.js";
import { mergeAuxiliaryFrames } from "./AuxFrameMerger.js";
import { mergeChatItems } from "./ChatItemMerger.js";
import { unifyChats } from "./ChatUnifier.js";
import { unifyCustomChatColors } from "./ColorUnifier.js";
import { unifyRecipients } from "./RecipientUnifier.js";

export interface MergeOutput {
  readonly primarySource: BackupSource;
  readonly info: BackupInfo;
  readonly frames: ReadonlyArray<Frame>;
  readonly mediaSourceByName: ReadonlyMap<string, string>;
  readonly referencedMediaNames: ReadonlySet<string>;
  readonly totalInputRecipients: number;
  readonly mergedRecipients: number;
  readonly totalInputChats: number;
  readonly mergedChats: number;
  readonly totalInputChatItems: number;
  readonly mergedChatItems: number;
  readonly deduplicatedChatItems: number;
  readonly droppedOrphanChatItems: number;
  readonly mediaPointersEnriched: number;
  readonly outputStats: ReturnType<typeof computeBackupStats>;
}

const selectPrimarySourceIndex = (
  sources: ReadonlyArray<BackupSource>,
  explicitIndex: number | undefined,
): number => {
  if (explicitIndex !== undefined) {
    return explicitIndex;
  }
  let bestIdx = 0;
  let bestTime = sources[0]?.info.backupTimeMs ?? 0n;
  for (let i = 1; i < sources.length; i++) {
    const candidate = sources[i];
    if (candidate !== undefined && candidate.info.backupTimeMs > bestTime) {
      bestTime = candidate.info.backupTimeMs;
      bestIdx = i;
    }
  }
  return bestIdx;
};

/**
 * Pure Effect-based merge engine that unifies multiple decoded Signal backups
 * into a single canonical, deduplicated, strictly ordered frame sequence
 * satisfying all `Backups.proto` and `libsignal` validation invariants.
 */
export const mergeBackupSources = Effect.fn("MergeEngine.mergeBackupSources")(function* (
  sources: ReadonlyArray<BackupSource>,
  options: MergeOptions = {},
): Effect.fn.Return<MergeOutput, BackupMergeError> {
  if (sources.length === 0) {
    return yield* BackupMergeError.make({
      message: "At least one backup source is required to merge",
    });
  }

  if (
    options.primaryIndex !== undefined &&
    (options.primaryIndex < 0 || options.primaryIndex >= sources.length)
  ) {
    return yield* BackupMergeError.make({
      message: `primaryIndex ${options.primaryIndex} is out of bounds for ${sources.length} input backups`,
    });
  }

  const primaryIdx = selectPrimarySourceIndex(sources, options.primaryIndex);
  const primarySource = sources[primaryIdx];
  if (primarySource === undefined) {
    return yield* BackupMergeError.make({
      message: "Failed to resolve primary backup source",
    });
  }

  // Order sources by priority: primary first, then remaining sorted by backupTimeMs descending
  const others = EffectArray.filter(sources, (_, idx) => idx !== primaryIdx).sort((a, b) =>
    a.info.backupTimeMs > b.info.backupTimeMs
      ? -1
      : a.info.backupTimeMs < b.info.backupTimeMs
        ? 1
        : a.index - b.index,
  );
  const orderedSources: ReadonlyArray<BackupSource> = [primarySource, ...others];

  // Build unified map of available local media files (primary source wins on collision)
  const mediaSourceByName = new Map<string, string>();
  for (const source of orderedSources) {
    for (const [mediaName, filePath] of source.availableMediaFiles) {
      if (!mediaSourceByName.has(mediaName)) {
        mediaSourceByName.set(mediaName, filePath);
      }
    }
  }

  // 1. Unify CustomChatColors
  const unifiedColors = unifyCustomChatColors(orderedSources);

  // 2. Unify Recipients (with Contact multi-key resolution & libsignal uniqueness guarantees)
  const unifiedRecipients = unifyRecipients(orderedSources);

  // 3. Unify Chats (with pinnedOrder normalization & color remapping)
  const unifiedChats = unifyChats({
    orderedSources,
    recipientIdMapBySource: unifiedRecipients.recipientIdMapBySource,
    colorIdMapBySource: unifiedColors.colorIdMapBySource,
  });

  // 4. Merge auxiliary frames (AccountData, Stickers, AdHocCalls, NotificationProfiles, ChatFolders)
  const aux = mergeAuxiliaryFrames({
    orderedSources,
    customChatColors: unifiedColors.customChatColors,
    colorIdMapBySource: unifiedColors.colorIdMapBySource,
    recipientIdMapBySource: unifiedRecipients.recipientIdMapBySource,
    validRecipientIds: unifiedRecipients.validRecipientIds,
    selfRecipientId: unifiedRecipients.selfRecipientId,
    mediaSourceByName,
  });

  if (aux.accountData === undefined) {
    return yield* BackupMergeError.make({
      message: "None of the input backups contained a valid AccountData frame",
    });
  }

  // 5. Merge and deduplicate ChatItems
  const deletedPolicy = options.deletedConflictPolicy ?? "newest-wins";
  const mergedItems = mergeChatItems({
    orderedSources,
    recipientIdMapBySource: unifiedRecipients.recipientIdMapBySource,
    chatIdMapBySource: unifiedChats.chatIdMapBySource,
    validRecipientIds: unifiedRecipients.validRecipientIds,
    mediaSourceByName,
    deletedConflictPolicy: deletedPolicy,
  });

  // 6. Assemble BackupInfo
  let maxBackupTimeMs = primarySource.info.backupTimeMs;
  let firstAppVersion = primarySource.info.firstAppVersion;
  for (const source of orderedSources) {
    if (source.info.backupTimeMs > maxBackupTimeMs) {
      maxBackupTimeMs = source.info.backupTimeMs;
    }
    if (firstAppVersion.length === 0 && source.info.firstAppVersion.length > 0) {
      firstAppVersion = source.info.firstAppVersion;
    }
  }
  const backupTimeMs =
    options.backupTimeMs !== undefined && options.backupTimeMs > maxBackupTimeMs
      ? options.backupTimeMs
      : maxBackupTimeMs;

  const info = create(BackupInfoSchema, {
    version: BACKUP_PROTO_VERSION,
    backupTimeMs,
    mediaRootBackupKey: new Uint8Array(primarySource.info.mediaRootBackupKey),
    currentAppVersion: options.appVersion ?? primarySource.info.currentAppVersion,
    firstAppVersion,
    debugInfo: new Uint8Array(0),
  });

  // 7. Assemble Frame sequence in strict Backups.proto & Signal encoding order:
  //    AccountData -> Recipients -> Chats -> StickerPacks -> FavoriteStickerList
  //    -> AdHocCalls -> NotificationProfiles -> ChatFolders -> ChatItems (MUST be last!)
  const frames: Array<Frame> = [];

  frames.push(create(FrameSchema, { item: { case: "account", value: aux.accountData } }));

  for (const recipient of unifiedRecipients.recipients) {
    frames.push(create(FrameSchema, { item: { case: "recipient", value: recipient } }));
  }

  for (const chat of unifiedChats.chats) {
    frames.push(create(FrameSchema, { item: { case: "chat", value: chat } }));
  }

  for (const pack of aux.installedStickerPacks) {
    frames.push(create(FrameSchema, { item: { case: "installedStickerPack", value: pack } }));
  }

  for (const pack of aux.hiddenStickerPacks) {
    frames.push(create(FrameSchema, { item: { case: "hiddenStickerPack", value: pack } }));
  }

  if (aux.favoriteStickerList !== undefined) {
    frames.push(
      create(FrameSchema, {
        item: { case: "favoriteStickerList", value: aux.favoriteStickerList },
      }),
    );
  }

  for (const call of aux.adHocCalls) {
    frames.push(create(FrameSchema, { item: { case: "adHocCall", value: call } }));
  }

  for (const profile of aux.notificationProfiles) {
    frames.push(create(FrameSchema, { item: { case: "notificationProfile", value: profile } }));
  }

  for (const folder of aux.chatFolders) {
    frames.push(create(FrameSchema, { item: { case: "chatFolder", value: folder } }));
  }

  for (const chatItem of mergedItems.chatItems) {
    frames.push(create(FrameSchema, { item: { case: "chatItem", value: chatItem } }));
  }

  const referencedMediaNames = collectReferencedLocalMediaNames(frames);
  const outputStats = computeBackupStats({ frames, availableMediaFiles: mediaSourceByName });

  return {
    primarySource,
    info,
    frames,
    mediaSourceByName,
    referencedMediaNames,
    totalInputRecipients: unifiedRecipients.totalInputRecipients,
    mergedRecipients: unifiedRecipients.recipients.length,
    totalInputChats: unifiedChats.totalInputChats,
    mergedChats: unifiedChats.chats.length,
    totalInputChatItems: mergedItems.totalInputChatItems,
    mergedChatItems: mergedItems.chatItems.length,
    deduplicatedChatItems: mergedItems.deduplicatedCount,
    droppedOrphanChatItems: mergedItems.droppedOrphanCount,
    mediaPointersEnriched: mergedItems.mediaPointersEnriched + aux.mediaPointersEnriched,
    outputStats,
  };
});
