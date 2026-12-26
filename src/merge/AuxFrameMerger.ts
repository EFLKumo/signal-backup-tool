import { clone, create } from "@bufbuild/protobuf";

import type { BackupSource } from "../domain/BackupTypes.js";
import { isNonEmptyBytes, toHex } from "../domain/Bytes.js";
import type {
  AccountData,
  AdHocCall,
  ChatFolder,
  ChatStyle_CustomChatColor,
  FavoriteStickerList,
  FavoriteStickerList_FavoriteSticker,
  NotificationProfile,
  StickerPack,
} from "../proto/gen/Backups_pb.js";
import {
  AccountData_AccountSettingsSchema,
  AccountDataSchema,
  AdHocCallSchema,
  ChatFolder_FolderType,
  ChatFolderSchema,
  FavoriteStickerList_FavoriteStickerSchema,
  FavoriteStickerListSchema,
  NotificationProfileSchema,
  StickerPackSchema,
} from "../proto/gen/Backups_pb.js";
import { enrichFilePointer } from "./ChatItemMerger.js";
import { remapChatStyle } from "./ChatUnifier.js";

const MAX_FAVORITE_STICKERS = 500;

export interface MergedAuxFramesResult {
  readonly accountData: AccountData | undefined;
  readonly installedStickerPacks: ReadonlyArray<StickerPack>;
  readonly hiddenStickerPacks: ReadonlyArray<StickerPack>;
  readonly favoriteStickerList: FavoriteStickerList | undefined;
  readonly adHocCalls: ReadonlyArray<AdHocCall>;
  readonly notificationProfiles: ReadonlyArray<NotificationProfile>;
  readonly chatFolders: ReadonlyArray<ChatFolder>;
  readonly mediaPointersEnriched: number;
}

const findAccountData = (source: BackupSource): AccountData | undefined => {
  for (const frame of source.frames) {
    if (frame.item.case === "account") {
      return frame.item.value;
    }
  }
  return undefined;
};

export interface MergeAuxiliaryFramesInput {
  readonly orderedSources: ReadonlyArray<BackupSource>;
  readonly customChatColors: ReadonlyArray<ChatStyle_CustomChatColor>;
  readonly colorIdMapBySource: ReadonlyMap<number, ReadonlyMap<bigint, bigint>>;
  readonly recipientIdMapBySource: ReadonlyMap<number, ReadonlyMap<bigint, bigint>>;
  readonly validRecipientIds: ReadonlySet<bigint>;
  readonly selfRecipientId: bigint | undefined;
  readonly mediaSourceByName: ReadonlyMap<string, string>;
}

export const mergeAuxiliaryFrames = ({
  colorIdMapBySource,
  customChatColors,
  mediaSourceByName,
  orderedSources,
  recipientIdMapBySource,
  selfRecipientId,
  validRecipientIds,
}: MergeAuxiliaryFramesInput): MergedAuxFramesResult => {
  let mediaPointersEnriched = 0;

  // 1. AccountData (must be exactly one, starting from highest-priority source)
  let accountData: AccountData | undefined;
  for (const source of orderedSources) {
    const raw = findAccountData(source);
    if (raw === undefined) {
      continue;
    }
    const colorMap = colorIdMapBySource.get(source.index);

    if (accountData === undefined) {
      accountData = clone(AccountDataSchema, raw);
      if (accountData.accountSettings === undefined) {
        accountData.accountSettings = create(AccountData_AccountSettingsSchema, {});
      }
      remapChatStyle({ style: accountData.accountSettings.defaultChatStyle, colorIdMap: colorMap });
      accountData.accountSettings.customChatColors = [...customChatColors];
    } else {
      // Fill missing optional/empty account fields from lower-priority sources
      if (!isNonEmptyBytes(accountData.profileKey) && isNonEmptyBytes(raw.profileKey)) {
        accountData.profileKey = new Uint8Array(raw.profileKey);
      }
      if (accountData.username === undefined && raw.username !== undefined) {
        accountData.username = raw.username;
      }
      if (accountData.usernameLink === undefined && raw.usernameLink !== undefined) {
        accountData.usernameLink = clone(AccountDataSchema, raw).usernameLink;
      }
      if (accountData.givenName.length === 0 && raw.givenName.length > 0) {
        accountData.givenName = raw.givenName;
      }
      if (accountData.familyName.length === 0 && raw.familyName.length > 0) {
        accountData.familyName = raw.familyName;
      }
      if (accountData.avatarUrl.length === 0 && raw.avatarUrl.length > 0) {
        accountData.avatarUrl = raw.avatarUrl;
      }
      if (accountData.avatarUrlPath.length === 0 && raw.avatarUrlPath.length > 0) {
        accountData.avatarUrlPath = raw.avatarUrlPath;
      }
      if (accountData.bioText.length === 0 && raw.bioText.length > 0) {
        accountData.bioText = raw.bioText;
      }
      if (accountData.bioEmoji.length === 0 && raw.bioEmoji.length > 0) {
        accountData.bioEmoji = raw.bioEmoji;
      }
      if (accountData.svrPin.length === 0 && raw.svrPin.length > 0) {
        accountData.svrPin = raw.svrPin;
      }
      if (
        accountData.donationSubscriberData === undefined &&
        raw.donationSubscriberData !== undefined
      ) {
        accountData.donationSubscriberData = clone(AccountDataSchema, raw).donationSubscriberData;
      }
      if (
        accountData.backupsSubscriberData === undefined &&
        raw.backupsSubscriberData !== undefined
      ) {
        accountData.backupsSubscriberData = clone(AccountDataSchema, raw).backupsSubscriberData;
      }
      if (
        accountData.androidSpecificSettings === undefined &&
        raw.androidSpecificSettings !== undefined
      ) {
        accountData.androidSpecificSettings = clone(AccountDataSchema, raw).androidSpecificSettings;
      }
      if (accountData.iosSpecificSettings === undefined && raw.iosSpecificSettings !== undefined) {
        accountData.iosSpecificSettings = clone(AccountDataSchema, raw).iosSpecificSettings;
      }

      // Enrich default wallpaper photo pointer if primary lacks disk copy
      const targetStyle = accountData.accountSettings?.defaultChatStyle;
      const sourceStyle = raw.accountSettings?.defaultChatStyle;
      if (
        targetStyle?.wallpaper.case === "wallpaperPhoto" &&
        sourceStyle?.wallpaper.case === "wallpaperPhoto"
      ) {
        if (
          enrichFilePointer({
            target: targetStyle.wallpaper.value,
            source: sourceStyle.wallpaper.value,
            mediaSourceByName,
          })
        ) {
          mediaPointersEnriched += 1;
        }
      }
    }
  }

  // 2. Installed & Hidden StickerPacks (installed takes precedence over hidden)
  const installedByPackId = new Map<string, StickerPack>();
  const hiddenByPackId = new Map<string, StickerPack>();

  for (const source of orderedSources) {
    for (const frame of source.frames) {
      if (frame.item.case === "installedStickerPack") {
        const key = toHex(frame.item.value.packId);
        if (!installedByPackId.has(key)) {
          installedByPackId.set(key, clone(StickerPackSchema, frame.item.value));
        }
      } else if (frame.item.case === "hiddenStickerPack") {
        const key = toHex(frame.item.value.packId);
        if (!hiddenByPackId.has(key)) {
          hiddenByPackId.set(key, clone(StickerPackSchema, frame.item.value));
        }
      }
    }
  }
  for (const installedKey of installedByPackId.keys()) {
    hiddenByPackId.delete(installedKey);
  }

  // 3. FavoriteStickerList (deduplicated by packId + stickerId, capped at 500)
  const favoritesByKey = new Map<string, FavoriteStickerList_FavoriteSticker>();
  for (const source of orderedSources) {
    for (const frame of source.frames) {
      if (frame.item.case !== "favoriteStickerList") {
        continue;
      }
      for (const fav of frame.item.value.favoriteSticker) {
        const key = `${toHex(fav.packId)}:${fav.stickerId}`;
        const existing = favoritesByKey.get(key);
        if (existing === undefined || fav.favoritedAtTimestamp > existing.favoritedAtTimestamp) {
          favoritesByKey.set(key, clone(FavoriteStickerList_FavoriteStickerSchema, fav));
        }
      }
    }
  }
  const favoriteStickers = Array.from(favoritesByKey.values())
    .sort((a, b) =>
      a.favoritedAtTimestamp > b.favoritedAtTimestamp
        ? -1
        : a.favoritedAtTimestamp < b.favoritedAtTimestamp
          ? 1
          : 0,
    )
    .slice(0, MAX_FAVORITE_STICKERS);

  const favoriteStickerList =
    favoriteStickers.length > 0
      ? create(FavoriteStickerListSchema, { favoriteSticker: favoriteStickers })
      : undefined;

  // 4. AdHocCalls (deduplicated by callId + remapped CallLink recipientId)
  const adHocByKey = new Map<string, AdHocCall>();
  for (const source of orderedSources) {
    const recMap = recipientIdMapBySource.get(source.index);
    for (const frame of source.frames) {
      if (frame.item.case !== "adHocCall") {
        continue;
      }
      const mappedRecipient = recMap?.get(frame.item.value.recipientId);
      if (mappedRecipient === undefined || !validRecipientIds.has(mappedRecipient)) {
        continue;
      }
      const call = clone(AdHocCallSchema, frame.item.value);
      call.recipientId = mappedRecipient;
      const key =
        call.callId !== 0n
          ? `id:${call.callId}:${call.recipientId}`
          : `ts:${call.recipientId}:${call.callTimestamp}`;
      if (!adHocByKey.has(key)) {
        adHocByKey.set(key, call);
      }
    }
  }

  // 5. NotificationProfiles (deduplicated by 16-byte id, remapped allowedMembers)
  const profilesById = new Map<string, NotificationProfile>();
  for (const source of orderedSources) {
    const recMap = recipientIdMapBySource.get(source.index);
    for (const frame of source.frames) {
      if (frame.item.case !== "notificationProfile") {
        continue;
      }
      const key = toHex(frame.item.value.id);
      if (profilesById.has(key)) {
        continue;
      }
      const profile = clone(NotificationProfileSchema, frame.item.value);
      const remappedMembers: Array<bigint> = [];
      const seen = new Set<bigint>();
      for (const oldMemberId of profile.allowedMembers) {
        const mapped = recMap?.get(oldMemberId);
        if (
          mapped !== undefined &&
          validRecipientIds.has(mapped) &&
          mapped !== selfRecipientId &&
          !seen.has(mapped)
        ) {
          seen.add(mapped);
          remappedMembers.push(mapped);
        }
      }
      profile.allowedMembers = remappedMembers;
      profilesById.set(key, profile);
    }
  }

  // 6. ChatFolders (at most one ALL folder; CUSTOM folders deduplicated by 16-byte id in render order)
  const chatFolders: Array<ChatFolder> = [];
  const seenFolderIds = new Set<string>();
  let hasAllFolder = false;

  for (const source of orderedSources) {
    const recMap = recipientIdMapBySource.get(source.index);
    for (const frame of source.frames) {
      if (frame.item.case !== "chatFolder") {
        continue;
      }
      const raw = frame.item.value;
      const idHex = toHex(raw.id);

      if (raw.folderType === ChatFolder_FolderType.ALL) {
        if (hasAllFolder) {
          continue;
        }
        hasAllFolder = true;
        seenFolderIds.add(idHex);
      } else {
        if (seenFolderIds.has(idHex)) {
          continue;
        }
        seenFolderIds.add(idHex);
      }

      const folder = clone(ChatFolderSchema, raw);
      const included: Array<bigint> = [];
      const includedSet = new Set<bigint>();
      for (const oldId of folder.includedRecipientIds) {
        const mapped = recMap?.get(oldId);
        if (mapped !== undefined && validRecipientIds.has(mapped) && !includedSet.has(mapped)) {
          includedSet.add(mapped);
          included.push(mapped);
        }
      }

      const excluded: Array<bigint> = [];
      const excludedSet = new Set<bigint>();
      for (const oldId of folder.excludedRecipientIds) {
        const mapped = recMap?.get(oldId);
        if (
          mapped !== undefined &&
          validRecipientIds.has(mapped) &&
          !includedSet.has(mapped) &&
          !excludedSet.has(mapped)
        ) {
          excludedSet.add(mapped);
          excluded.push(mapped);
        }
      }

      folder.includedRecipientIds = included;
      folder.excludedRecipientIds = excluded;
      chatFolders.push(folder);
    }
  }

  return {
    accountData,
    installedStickerPacks: Array.from(installedByPackId.values()),
    hiddenStickerPacks: Array.from(hiddenByPackId.values()),
    favoriteStickerList,
    adHocCalls: Array.from(adHocByKey.values()),
    notificationProfiles: Array.from(profilesById.values()),
    chatFolders,
    mediaPointersEnriched,
  };
};
