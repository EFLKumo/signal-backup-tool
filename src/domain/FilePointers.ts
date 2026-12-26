import type {
  AccountData,
  Chat,
  ChatItem,
  ChatStyle,
  FilePointer,
  Frame,
} from "../proto/gen/Backups_pb.js";
import { computeLocalBackupMediaName, isNonEmptyBytes } from "./Bytes.js";

/**
 * Extracts the local backup mediaName (`hex(sha256(plaintextHash || localKey))`)
 * from a `FilePointer` if both `plaintextHash` and `localKey` are present.
 */
export const getLocalMediaNameFromFilePointer = (
  pointer: FilePointer | undefined,
): string | undefined => {
  const locator = pointer?.locatorInfo;
  if (locator === undefined) {
    return undefined;
  }
  if (locator.integrityCheck.case !== "plaintextHash") {
    return undefined;
  }
  const plaintextHash = locator.integrityCheck.value;
  const localKey = locator.localKey;
  if (!isNonEmptyBytes(plaintextHash) || !isNonEmptyBytes(localKey)) {
    return undefined;
  }
  return computeLocalBackupMediaName({ plaintextHash, localKey });
};

const visitChatStyle = (
  style: ChatStyle | undefined,
  visit: (pointer: FilePointer) => void,
): void => {
  if (style === undefined) {
    return;
  }
  if (style.wallpaper.case === "wallpaperPhoto") {
    visit(style.wallpaper.value);
  }
};

const visitAccountFilePointers = (
  account: AccountData,
  visit: (pointer: FilePointer) => void,
): void => {
  visitChatStyle(account.accountSettings?.defaultChatStyle, visit);
};

const visitChatFilePointers = (chat: Chat, visit: (pointer: FilePointer) => void): void => {
  visitChatStyle(chat.style, visit);
};

const visitChatItemFilePointers = (
  chatItem: ChatItem,
  visit: (pointer: FilePointer) => void,
): void => {
  for (const revision of chatItem.revisions) {
    visitChatItemFilePointers(revision, visit);
  }

  switch (chatItem.item.case) {
    case "standardMessage": {
      const msg = chatItem.item.value;
      for (const att of msg.attachments) {
        if (att.pointer !== undefined) {
          visit(att.pointer);
        }
      }
      if (msg.longText !== undefined) {
        visit(msg.longText);
      }
      for (const lp of msg.linkPreview) {
        if (lp.image !== undefined) {
          visit(lp.image);
        }
      }
      if (msg.quote !== undefined) {
        for (const qa of msg.quote.attachments) {
          if (qa.thumbnail?.pointer !== undefined) {
            visit(qa.thumbnail.pointer);
          }
        }
      }
      break;
    }
    case "contactMessage": {
      const avatar = chatItem.item.value.contact?.avatar;
      if (avatar !== undefined) {
        visit(avatar);
      }
      break;
    }
    case "stickerMessage": {
      const data = chatItem.item.value.sticker?.data;
      if (data !== undefined) {
        visit(data);
      }
      break;
    }
    case "viewOnceMessage": {
      const pointer = chatItem.item.value.attachment?.pointer;
      if (pointer !== undefined) {
        visit(pointer);
      }
      break;
    }
    case "directStoryReplyMessage": {
      const reply = chatItem.item.value.reply;
      if (reply.case === "textReply" && reply.value.longText !== undefined) {
        visit(reply.value.longText);
      }
      break;
    }
    default:
      break;
  }
};

export const visitFrameFilePointers = (input: {
  readonly frame: Frame;
  readonly visit: (pointer: FilePointer) => void;
}): void => {
  switch (input.frame.item.case) {
    case "account":
      visitAccountFilePointers(input.frame.item.value, input.visit);
      break;
    case "chat":
      visitChatFilePointers(input.frame.item.value, input.visit);
      break;
    case "chatItem":
      visitChatItemFilePointers(input.frame.item.value, input.visit);
      break;
    default:
      break;
  }
};

export const collectReferencedLocalMediaNames = (frames: ReadonlyArray<Frame>): Set<string> => {
  const names = new Set<string>();
  for (const frame of frames) {
    visitFrameFilePointers({
      frame,
      visit: (pointer) => {
        const mediaName = getLocalMediaNameFromFilePointer(pointer);
        if (mediaName !== undefined) {
          names.add(mediaName);
        }
      },
    });
  }
  return names;
};
