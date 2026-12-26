import type { Frame } from "../proto/gen/Backups_pb.js";
import type { BackupStats } from "./BackupTypes.js";
import { collectReferencedLocalMediaNames } from "./FilePointers.js";

export const computeBackupStats = (input: {
  readonly frames: ReadonlyArray<Frame>;
  readonly availableMediaFiles: ReadonlyMap<string, string>;
}): BackupStats => {
  const { availableMediaFiles, frames } = input;
  let recipients = 0;
  let contacts = 0;
  let groups = 0;
  let distributionLists = 0;
  let callLinks = 0;
  let chats = 0;
  let chatItems = 0;
  let installedStickerPacks = 0;
  let hiddenStickerPacks = 0;
  let favoriteStickers = 0;
  let adHocCalls = 0;
  let notificationProfiles = 0;
  let chatFolders = 0;

  for (const frame of frames) {
    switch (frame.item.case) {
      case "recipient": {
        recipients += 1;
        switch (frame.item.value.destination.case) {
          case "contact":
            contacts += 1;
            break;
          case "group":
            groups += 1;
            break;
          case "distributionList":
            distributionLists += 1;
            break;
          case "callLink":
            callLinks += 1;
            break;
          default:
            break;
        }
        break;
      }
      case "chat":
        chats += 1;
        break;
      case "chatItem":
        chatItems += 1;
        break;
      case "installedStickerPack":
        installedStickerPacks += 1;
        break;
      case "hiddenStickerPack":
        hiddenStickerPacks += 1;
        break;
      case "favoriteStickerList":
        favoriteStickers += frame.item.value.favoriteSticker.length;
        break;
      case "adHocCall":
        adHocCalls += 1;
        break;
      case "notificationProfile":
        notificationProfiles += 1;
        break;
      case "chatFolder":
        chatFolders += 1;
        break;
      default:
        break;
    }
  }

  const referenced = collectReferencedLocalMediaNames(frames);
  let availableCount = 0;
  let missingCount = 0;
  for (const mediaName of referenced) {
    if (availableMediaFiles.has(mediaName)) {
      availableCount += 1;
    } else {
      missingCount += 1;
    }
  }

  return {
    totalFrames: frames.length,
    recipients,
    contacts,
    groups,
    distributionLists,
    callLinks,
    chats,
    chatItems,
    installedStickerPacks,
    hiddenStickerPacks,
    favoriteStickers,
    adHocCalls,
    notificationProfiles,
    chatFolders,
    referencedMediaFiles: referenced.size,
    availableMediaFiles: availableCount,
    missingMediaFiles: missingCount,
  };
};
