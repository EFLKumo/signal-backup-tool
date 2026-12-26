import { clone } from "@bufbuild/protobuf";

import type { ChatItem, Reaction, SendStatus } from "../proto/gen/Backups_pb.js";
import { ChatItemSchema } from "../proto/gen/Backups_pb.js";

export interface RemapContext {
  readonly recipientMap: ReadonlyMap<bigint, bigint>;
  readonly chatMap: ReadonlyMap<bigint, bigint>;
  readonly validRecipientIds: ReadonlySet<bigint>;
}

const remapReactions = (reactions: Array<Reaction>, ctx: RemapContext): Array<Reaction> => {
  const out: Array<Reaction> = [];
  for (const reaction of reactions) {
    const mappedAuthor = ctx.recipientMap.get(reaction.authorId);
    if (mappedAuthor !== undefined && ctx.validRecipientIds.has(mappedAuthor)) {
      reaction.authorId = mappedAuthor;
      out.push(reaction);
    }
  }
  return out;
};

const remapSendStatuses = (statuses: Array<SendStatus>, ctx: RemapContext): Array<SendStatus> => {
  const out: Array<SendStatus> = [];
  for (const status of statuses) {
    const mappedRecipient = ctx.recipientMap.get(status.recipientId);
    if (mappedRecipient !== undefined && ctx.validRecipientIds.has(mappedRecipient)) {
      status.recipientId = mappedRecipient;
      out.push(status);
    }
  }
  return out;
};

export interface RemapChatItemInput {
  readonly raw: ChatItem;
  readonly ctx: RemapContext;
}

/**
 * Clones and remaps EVERY `chatId` and `recipientId` reference inside a
 * `ChatItem` (including recursively within `revisions`). Returns `undefined`
 * if the owning `chatId` or `authorId` could not be mapped.
 */
export const remapChatItem = ({ ctx, raw }: RemapChatItemInput): ChatItem | undefined => {
  const mappedChatId = ctx.chatMap.get(raw.chatId);
  const mappedAuthorId = ctx.recipientMap.get(raw.authorId);
  if (
    mappedChatId === undefined ||
    mappedAuthorId === undefined ||
    !ctx.validRecipientIds.has(mappedAuthorId)
  ) {
    return undefined;
  }

  const item = clone(ChatItemSchema, raw);
  item.chatId = mappedChatId;
  item.authorId = mappedAuthorId;

  // Remap revisions recursively
  const mappedRevisions: Array<ChatItem> = [];
  for (const rev of item.revisions) {
    const mappedRev = remapChatItem({ raw: rev, ctx });
    if (mappedRev !== undefined) {
      mappedRev.revisions = [];
      mappedRev.pinDetails = undefined;
      mappedRevisions.push(mappedRev);
    }
  }
  item.revisions = mappedRevisions;

  // Remap outgoing send statuses
  if (item.directionalDetails.case === "outgoing") {
    item.directionalDetails.value.sendStatus = remapSendStatuses(
      item.directionalDetails.value.sendStatus,
      ctx,
    );
  }

  // Remap item-specific recipient references
  switch (item.item.case) {
    case "standardMessage": {
      const msg = item.item.value;
      msg.reactions = remapReactions(msg.reactions, ctx);

      if (msg.quote !== undefined) {
        const mappedQuoteAuthor = ctx.recipientMap.get(msg.quote.authorId);
        if (mappedQuoteAuthor !== undefined && ctx.validRecipientIds.has(mappedQuoteAuthor)) {
          msg.quote.authorId = mappedQuoteAuthor;
        } else {
          // Cannot keep a quote with a dangling authorId
          msg.quote = undefined;
        }

        if (
          msg.quote !== undefined &&
          msg.quote.privateReplyDescriptor.case === "privateReplyGroupRecipientId"
        ) {
          const mappedGroupRecId = ctx.recipientMap.get(msg.quote.privateReplyDescriptor.value);
          if (mappedGroupRecId !== undefined && ctx.validRecipientIds.has(mappedGroupRecId)) {
            msg.quote.privateReplyDescriptor = {
              case: "privateReplyGroupRecipientId",
              value: mappedGroupRecId,
            };
          } else {
            msg.quote.privateReplyDescriptor = {
              case: "unknownPrivateReply",
              value: true,
            };
          }
        }
      }
      break;
    }
    case "contactMessage": {
      item.item.value.reactions = remapReactions(item.item.value.reactions, ctx);
      break;
    }
    case "stickerMessage": {
      item.item.value.reactions = remapReactions(item.item.value.reactions, ctx);
      break;
    }
    case "viewOnceMessage": {
      item.item.value.reactions = remapReactions(item.item.value.reactions, ctx);
      break;
    }
    case "directStoryReplyMessage": {
      item.item.value.reactions = remapReactions(item.item.value.reactions, ctx);
      break;
    }
    case "poll": {
      const poll = item.item.value;
      poll.reactions = remapReactions(poll.reactions, ctx);
      for (const option of poll.options) {
        const validVotes = [];
        for (const vote of option.votes) {
          const mappedVoter = ctx.recipientMap.get(vote.voterId);
          if (mappedVoter !== undefined && ctx.validRecipientIds.has(mappedVoter)) {
            vote.voterId = mappedVoter;
            validVotes.push(vote);
          }
        }
        option.votes = validVotes;
      }
      break;
    }
    case "adminDeletedMessage": {
      const mappedAdmin = ctx.recipientMap.get(item.item.value.adminId);
      if (mappedAdmin === undefined || !ctx.validRecipientIds.has(mappedAdmin)) {
        return undefined;
      }
      item.item.value.adminId = mappedAdmin;
      break;
    }
    case "updateMessage": {
      const upd = item.item.value.update;
      if (upd.case === "groupCall") {
        if (upd.value.ringerRecipientId !== undefined) {
          const mappedRinger = ctx.recipientMap.get(upd.value.ringerRecipientId);
          upd.value.ringerRecipientId =
            mappedRinger !== undefined && ctx.validRecipientIds.has(mappedRinger)
              ? mappedRinger
              : undefined;
        }
        if (upd.value.startedCallRecipientId !== undefined) {
          const mappedStarter = ctx.recipientMap.get(upd.value.startedCallRecipientId);
          upd.value.startedCallRecipientId =
            mappedStarter !== undefined && ctx.validRecipientIds.has(mappedStarter)
              ? mappedStarter
              : undefined;
        }
      } else if (upd.case === "pinMessage") {
        const mappedPinAuthor = ctx.recipientMap.get(upd.value.authorId);
        if (mappedPinAuthor === undefined || !ctx.validRecipientIds.has(mappedPinAuthor)) {
          return undefined;
        }
        upd.value.authorId = mappedPinAuthor;
      }
      break;
    }
    default:
      break;
  }

  return item;
};
