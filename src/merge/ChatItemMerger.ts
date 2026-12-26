import { clone, toBinary } from "@bufbuild/protobuf";
import { Array as EffectArray } from "effect";

import type { BackupSource, DeletedConflictPolicy } from "../domain/BackupTypes.js";
import { bytesEqual, isNonEmptyBytes, toHex } from "../domain/Bytes.js";
import { getLocalMediaNameFromFilePointer } from "../domain/FilePointers.js";
import type {
  ChatItem,
  FilePointer,
  MessageAttachment,
  Poll,
  Reaction,
  SendStatus,
  StandardMessage,
} from "../proto/gen/Backups_pb.js";
import {
  ChatItemSchema,
  FilePointer_LocatorInfoSchema,
  FilePointerSchema,
  GroupChangeChatUpdateSchema,
  MessageAttachmentSchema,
  Poll_PollOption_PollVoteSchema,
  ReactionSchema,
  SendStatusSchema,
} from "../proto/gen/Backups_pb.js";
import { remapChatItem, type RemapContext } from "./IdRemapper.js";

export interface MergedChatItemsResult {
  readonly chatItems: ReadonlyArray<ChatItem>;
  readonly totalInputChatItems: number;
  readonly deduplicatedCount: number;
  readonly droppedOrphanCount: number;
  readonly mediaPointersEnriched: number;
}

const isDeletedTombstone = (item: ChatItem): boolean =>
  item.item.case === "remoteDeletedMessage" || item.item.case === "adminDeletedMessage";

const deliveryStatusRank = (status: SendStatus): number => {
  switch (status.deliveryStatus.case) {
    case "viewed":
      return 6;
    case "read":
      return 5;
    case "delivered":
      return 4;
    case "sent":
      return 3;
    case "pending":
      return 2;
    case "skipped":
      return 1;
    case "failed":
      return 0;
    case undefined:
      return 2;
  }
};

const mergeSendStatusLists = (
  primary: ReadonlyArray<SendStatus>,
  secondary: ReadonlyArray<SendStatus>,
): Array<SendStatus> => {
  const byRecipient = new Map<bigint, SendStatus>();
  const insert = (status: SendStatus): void => {
    const existing = byRecipient.get(status.recipientId);
    if (existing === undefined) {
      byRecipient.set(status.recipientId, clone(SendStatusSchema, status));
      return;
    }
    const existingRank = deliveryStatusRank(existing);
    const incomingRank = deliveryStatusRank(status);
    if (
      incomingRank > existingRank ||
      (incomingRank === existingRank && status.timestamp > existing.timestamp)
    ) {
      byRecipient.set(status.recipientId, clone(SendStatusSchema, status));
    }
  };
  for (const s of primary) {
    insert(s);
  }
  for (const s of secondary) {
    insert(s);
  }
  return Array.from(byRecipient.values());
};

const mergeReactionLists = (
  primary: ReadonlyArray<Reaction>,
  secondary: ReadonlyArray<Reaction>,
): Array<Reaction> => {
  const byAuthor = new Map<bigint, Reaction>();
  const insert = (reaction: Reaction): void => {
    const existing = byAuthor.get(reaction.authorId);
    if (existing === undefined) {
      byAuthor.set(reaction.authorId, clone(ReactionSchema, reaction));
      return;
    }
    if (
      reaction.sentTimestamp > existing.sentTimestamp ||
      (reaction.sentTimestamp === existing.sentTimestamp && reaction.sortOrder > existing.sortOrder)
    ) {
      byAuthor.set(reaction.authorId, clone(ReactionSchema, reaction));
    }
  };
  for (const r of primary) {
    insert(r);
  }
  for (const r of secondary) {
    insert(r);
  }
  return Array.from(byAuthor.values()).sort((a, b) =>
    a.sortOrder < b.sortOrder ? -1 : a.sortOrder > b.sortOrder ? 1 : 0,
  );
};

const deduplicatePollVotes = (poll: Poll): void => {
  for (const option of poll.options) {
    const byVoter = new Map<bigint, (typeof option.votes)[number]>();
    for (const vote of option.votes) {
      const existing = byVoter.get(vote.voterId);
      if (existing === undefined || vote.voteCount > existing.voteCount) {
        byVoter.set(vote.voterId, clone(Poll_PollOption_PollVoteSchema, vote));
      }
    }
    option.votes = Array.from(byVoter.values());
  }
};

/**
 * Ensures internal per-recipient uniqueness invariants (e.g. after two source
 * contacts were unified into one recipient).
 */
const normalizeChatItemInternals = (item: ChatItem): void => {
  for (const rev of item.revisions) {
    normalizeChatItemInternals(rev);
  }
  if (item.directionalDetails.case === "outgoing") {
    item.directionalDetails.value.sendStatus = mergeSendStatusLists(
      item.directionalDetails.value.sendStatus,
      [],
    );
  }
  switch (item.item.case) {
    case "standardMessage":
      item.item.value.reactions = mergeReactionLists(item.item.value.reactions, []);
      break;
    case "contactMessage":
      item.item.value.reactions = mergeReactionLists(item.item.value.reactions, []);
      break;
    case "stickerMessage":
      item.item.value.reactions = mergeReactionLists(item.item.value.reactions, []);
      break;
    case "viewOnceMessage":
      item.item.value.reactions = mergeReactionLists(item.item.value.reactions, []);
      break;
    case "directStoryReplyMessage":
      item.item.value.reactions = mergeReactionLists(item.item.value.reactions, []);
      break;
    case "poll":
      item.item.value.reactions = mergeReactionLists(item.item.value.reactions, []);
      deduplicatePollVotes(item.item.value);
      break;
    default:
      break;
  }
};

const hasLocalMediaOnDisk = (
  pointer: FilePointer | undefined,
  mediaSourceByName: ReadonlyMap<string, string>,
): boolean => {
  const mediaName = getLocalMediaNameFromFilePointer(pointer);
  return mediaName !== undefined && mediaSourceByName.has(mediaName);
};

export interface EnrichFilePointerInput {
  readonly target: FilePointer;
  readonly source: FilePointer;
  readonly mediaSourceByName: ReadonlyMap<string, string>;
}

export const enrichFilePointer = ({
  mediaSourceByName,
  source,
  target,
}: EnrichFilePointerInput): boolean => {
  let enriched = false;

  const targetHasDisk = hasLocalMediaOnDisk(target, mediaSourceByName);
  const sourceHasDisk = hasLocalMediaOnDisk(source, mediaSourceByName);

  if (!targetHasDisk && sourceHasDisk && source.locatorInfo !== undefined) {
    if (target.locatorInfo === undefined) {
      target.locatorInfo = clone(FilePointer_LocatorInfoSchema, source.locatorInfo);
    } else {
      target.locatorInfo.localKey =
        source.locatorInfo.localKey !== undefined
          ? new Uint8Array(source.locatorInfo.localKey)
          : undefined;
      if (source.locatorInfo.integrityCheck.case === "plaintextHash") {
        target.locatorInfo.integrityCheck = {
          case: "plaintextHash",
          value: new Uint8Array(source.locatorInfo.integrityCheck.value),
        };
      }
      if (!isNonEmptyBytes(target.locatorInfo.key) && isNonEmptyBytes(source.locatorInfo.key)) {
        target.locatorInfo.key = new Uint8Array(source.locatorInfo.key);
      }
      if (target.locatorInfo.size === 0 && source.locatorInfo.size > 0) {
        target.locatorInfo.size = source.locatorInfo.size;
      }
    }
    enriched = true;
  }

  if (target.locatorInfo !== undefined && source.locatorInfo !== undefined) {
    if (
      target.locatorInfo.mediaTierCdnNumber === undefined &&
      source.locatorInfo.mediaTierCdnNumber !== undefined
    ) {
      target.locatorInfo.mediaTierCdnNumber = source.locatorInfo.mediaTierCdnNumber;
    }
    if (
      target.locatorInfo.transitCdnKey === undefined &&
      target.locatorInfo.transitCdnNumber === undefined &&
      source.locatorInfo.transitCdnKey !== undefined &&
      source.locatorInfo.transitCdnNumber !== undefined
    ) {
      target.locatorInfo.transitCdnKey = source.locatorInfo.transitCdnKey;
      target.locatorInfo.transitCdnNumber = source.locatorInfo.transitCdnNumber;
      if (source.locatorInfo.transitTierUploadTimestamp !== undefined) {
        target.locatorInfo.transitTierUploadTimestamp =
          source.locatorInfo.transitTierUploadTimestamp;
      }
    }
  }

  if (target.contentType === undefined && source.contentType !== undefined) {
    target.contentType = source.contentType;
  }
  if (target.fileName === undefined && source.fileName !== undefined) {
    target.fileName = source.fileName;
  }
  if (target.width === undefined && source.width !== undefined) {
    target.width = source.width;
  }
  if (target.height === undefined && source.height !== undefined) {
    target.height = source.height;
  }
  if (target.caption === undefined && source.caption !== undefined) {
    target.caption = source.caption;
  }
  if (target.blurHash === undefined && source.blurHash !== undefined) {
    target.blurHash = source.blurHash;
  }
  if (target.audioWaveform === undefined && source.audioWaveform !== undefined) {
    target.audioWaveform = new Uint8Array(source.audioWaveform);
  }
  if (target.audioDurationSeconds === undefined && source.audioDurationSeconds !== undefined) {
    target.audioDurationSeconds = source.audioDurationSeconds;
  }

  return enriched;
};

const findMatchingAttachment = (
  target: MessageAttachment,
  index: number,
  candidates: ReadonlyArray<MessageAttachment>,
): MessageAttachment | undefined => {
  if (isNonEmptyBytes(target.clientUuid)) {
    for (const c of candidates) {
      if (bytesEqual(c.clientUuid, target.clientUuid)) {
        return c;
      }
    }
  }
  const targetHash =
    target.pointer?.locatorInfo?.integrityCheck.case === "plaintextHash"
      ? target.pointer.locatorInfo.integrityCheck.value
      : undefined;
  if (isNonEmptyBytes(targetHash)) {
    for (const c of candidates) {
      const ch =
        c.pointer?.locatorInfo?.integrityCheck.case === "plaintextHash"
          ? c.pointer.locatorInfo.integrityCheck.value
          : undefined;
      if (bytesEqual(ch, targetHash)) {
        return c;
      }
    }
  }
  return candidates[index];
};

const enrichStandardMessage = (
  target: StandardMessage,
  source: StandardMessage,
  mediaSourceByName: ReadonlyMap<string, string>,
): number => {
  let enriched = 0;

  target.reactions = mergeReactionLists(target.reactions, source.reactions);

  if (target.attachments.length === 0 && source.attachments.length > 0) {
    target.attachments = EffectArray.map(source.attachments, (a) =>
      clone(MessageAttachmentSchema, a),
    );
    enriched += target.attachments.length;
  } else {
    for (let i = 0; i < target.attachments.length; i++) {
      const att = target.attachments[i];
      if (att === undefined) {
        continue;
      }
      const match = findMatchingAttachment(att, i, source.attachments);
      if (match === undefined) {
        continue;
      }
      if (match.wasDownloaded) {
        att.wasDownloaded = true;
      }
      if (att.pointer !== undefined && match.pointer !== undefined) {
        if (enrichFilePointer({ target: att.pointer, source: match.pointer, mediaSourceByName })) {
          enriched += 1;
        }
      } else if (att.pointer === undefined && match.pointer !== undefined) {
        att.pointer = clone(FilePointerSchema, match.pointer);
        enriched += 1;
      }
    }
  }

  if (target.longText !== undefined && source.longText !== undefined) {
    if (
      enrichFilePointer({ target: target.longText, source: source.longText, mediaSourceByName })
    ) {
      enriched += 1;
    }
  } else if (target.longText === undefined && source.longText !== undefined) {
    target.longText = clone(FilePointerSchema, source.longText);
    enriched += 1;
  }

  for (let i = 0; i < target.linkPreview.length; i++) {
    const lp = target.linkPreview[i];
    const slp = source.linkPreview[i];
    if (lp?.image !== undefined && slp?.image !== undefined) {
      if (enrichFilePointer({ target: lp.image, source: slp.image, mediaSourceByName })) {
        enriched += 1;
      }
    }
  }

  if (target.quote !== undefined && source.quote !== undefined) {
    for (let i = 0; i < target.quote.attachments.length; i++) {
      const qa = target.quote.attachments[i];
      const sqa = source.quote.attachments[i];
      if (qa?.thumbnail?.pointer !== undefined && sqa?.thumbnail?.pointer !== undefined) {
        if (
          enrichFilePointer({
            target: qa.thumbnail.pointer,
            source: sqa.thumbnail.pointer,
            mediaSourceByName,
          })
        ) {
          enriched += 1;
        }
      }
    }
  }

  return enriched;
};

const mergeDirectionalDetails = (target: ChatItem, source: ChatItem): void => {
  if (
    target.directionalDetails.case === "incoming" &&
    source.directionalDetails.case === "incoming"
  ) {
    const t = target.directionalDetails.value;
    const s = source.directionalDetails.value;
    t.read = t.read || s.read;
    t.sealedSender = t.sealedSender || s.sealedSender;
    if (s.dateReceived > 0n && (t.dateReceived === 0n || s.dateReceived < t.dateReceived)) {
      t.dateReceived = s.dateReceived;
    }
    if (t.dateServerSent === undefined && s.dateServerSent !== undefined) {
      t.dateServerSent = s.dateServerSent;
    }
  } else if (
    target.directionalDetails.case === "outgoing" &&
    source.directionalDetails.case === "outgoing"
  ) {
    const t = target.directionalDetails.value;
    const s = source.directionalDetails.value;
    t.sendStatus = mergeSendStatusLists(t.sendStatus, s.sendStatus);
    if (s.dateReceived > 0n && (t.dateReceived === 0n || s.dateReceived < t.dateReceived)) {
      t.dateReceived = s.dateReceived;
    }
  }
};

const mergeSingleVersionContent = (
  target: ChatItem,
  source: ChatItem,
  mediaSourceByName: ReadonlyMap<string, string>,
): number => {
  let enriched = 0;

  mergeDirectionalDetails(target, source);

  if (target.expireStartDate === undefined && source.expireStartDate !== undefined) {
    target.expireStartDate = source.expireStartDate;
  } else if (
    target.expireStartDate !== undefined &&
    source.expireStartDate !== undefined &&
    source.expireStartDate < target.expireStartDate
  ) {
    target.expireStartDate = source.expireStartDate;
  }
  if (target.expiresInMs === undefined && source.expiresInMs !== undefined) {
    target.expiresInMs = source.expiresInMs;
  }

  if (target.pinDetails === undefined && source.pinDetails !== undefined) {
    target.pinDetails = { ...source.pinDetails };
  } else if (
    target.pinDetails !== undefined &&
    source.pinDetails !== undefined &&
    source.pinDetails.pinnedAtTimestamp > target.pinDetails.pinnedAtTimestamp
  ) {
    target.pinDetails = { ...source.pinDetails };
  }

  if (target.item.case !== source.item.case) {
    return enriched;
  }

  switch (target.item.case) {
    case "standardMessage": {
      if (source.item.case === "standardMessage") {
        enriched += enrichStandardMessage(target.item.value, source.item.value, mediaSourceByName);
      }
      break;
    }
    case "contactMessage": {
      if (source.item.case === "contactMessage") {
        target.item.value.reactions = mergeReactionLists(
          target.item.value.reactions,
          source.item.value.reactions,
        );
        if (
          target.item.value.contact?.avatar !== undefined &&
          source.item.value.contact?.avatar !== undefined &&
          enrichFilePointer({
            target: target.item.value.contact.avatar,
            source: source.item.value.contact.avatar,
            mediaSourceByName,
          })
        ) {
          enriched += 1;
        }
      }
      break;
    }
    case "stickerMessage": {
      if (source.item.case === "stickerMessage") {
        target.item.value.reactions = mergeReactionLists(
          target.item.value.reactions,
          source.item.value.reactions,
        );
        if (
          target.item.value.sticker?.data !== undefined &&
          source.item.value.sticker?.data !== undefined &&
          enrichFilePointer({
            target: target.item.value.sticker.data,
            source: source.item.value.sticker.data,
            mediaSourceByName,
          })
        ) {
          enriched += 1;
        }
      }
      break;
    }
    case "viewOnceMessage": {
      if (source.item.case === "viewOnceMessage") {
        target.item.value.reactions = mergeReactionLists(
          target.item.value.reactions,
          source.item.value.reactions,
        );
        if (
          target.item.value.attachment?.pointer !== undefined &&
          source.item.value.attachment?.pointer !== undefined &&
          enrichFilePointer({
            target: target.item.value.attachment.pointer,
            source: source.item.value.attachment.pointer,
            mediaSourceByName,
          })
        ) {
          enriched += 1;
        }
      }
      break;
    }
    case "directStoryReplyMessage": {
      if (source.item.case === "directStoryReplyMessage") {
        target.item.value.reactions = mergeReactionLists(
          target.item.value.reactions,
          source.item.value.reactions,
        );
        if (
          target.item.value.reply.case === "textReply" &&
          source.item.value.reply.case === "textReply" &&
          target.item.value.reply.value.longText !== undefined &&
          source.item.value.reply.value.longText !== undefined &&
          enrichFilePointer({
            target: target.item.value.reply.value.longText,
            source: source.item.value.reply.value.longText,
            mediaSourceByName,
          })
        ) {
          enriched += 1;
        }
      }
      break;
    }
    case "poll": {
      if (source.item.case === "poll") {
        const tp = target.item.value;
        const sp = source.item.value;
        tp.hasEnded = tp.hasEnded || sp.hasEnded;
        tp.reactions = mergeReactionLists(tp.reactions, sp.reactions);
        for (let i = 0; i < tp.options.length; i++) {
          const to = tp.options[i];
          const so = sp.options[i];
          if (to !== undefined && so !== undefined) {
            to.votes = [...to.votes, ...so.votes];
          }
        }
        deduplicatePollVotes(tp);
      }
      break;
    }
    case "updateMessage": {
      if (source.item.case === "updateMessage") {
        const tu = target.item.value.update;
        const su = source.item.value.update;
        if (tu.case === "individualCall" && su.case === "individualCall") {
          tu.value.read = tu.value.read || su.value.read;
          if (tu.value.callId === undefined && su.value.callId !== undefined) {
            tu.value.callId = su.value.callId;
          }
        } else if (tu.case === "groupCall" && su.case === "groupCall") {
          tu.value.read = tu.value.read || su.value.read;
          if (tu.value.callId === undefined && su.value.callId !== undefined) {
            tu.value.callId = su.value.callId;
          }
          if (
            tu.value.endedCallTimestamp === undefined &&
            su.value.endedCallTimestamp !== undefined
          ) {
            tu.value.endedCallTimestamp = su.value.endedCallTimestamp;
          }
          if (
            tu.value.ringerRecipientId === undefined &&
            su.value.ringerRecipientId !== undefined
          ) {
            tu.value.ringerRecipientId = su.value.ringerRecipientId;
          }
          if (
            tu.value.startedCallRecipientId === undefined &&
            su.value.startedCallRecipientId !== undefined
          ) {
            tu.value.startedCallRecipientId = su.value.startedCallRecipientId;
          }
        }
      }
      break;
    }
    default:
      break;
  }

  return enriched;
};

const stripRevisions = (item: ChatItem): ChatItem => {
  const copy = clone(ChatItemSchema, item);
  copy.revisions = [];
  return copy;
};

const mergeChatItemPair = (
  existing: ChatItem,
  incoming: ChatItem,
  policy: DeletedConflictPolicy,
  mediaSourceByName: ReadonlyMap<string, string>,
): { readonly merged: ChatItem; readonly enriched: number } => {
  // Handle tombstone vs content conflicts
  const existingDeleted = isDeletedTombstone(existing);
  const incomingDeleted = isDeletedTombstone(incoming);
  if (existingDeleted !== incomingDeleted) {
    if (policy === "preserve-content") {
      return {
        merged: existingDeleted ? clone(ChatItemSchema, incoming) : existing,
        enriched: 0,
      };
    }
    // newest-wins: `existing` always comes from higher-priority (newer) source
    return { merged: existing, enriched: 0 };
  }

  // Handle edit-history / revisions unification when either side has edits or different dateSent
  if (
    existing.revisions.length > 0 ||
    incoming.revisions.length > 0 ||
    existing.dateSent !== incoming.dateSent
  ) {
    const versionMap = new Map<bigint, ChatItem>();
    let enriched = 0;

    const addVersion = (ver: ChatItem, isHigherPriority: boolean): void => {
      const prev = versionMap.get(ver.dateSent);
      if (prev === undefined) {
        versionMap.set(ver.dateSent, stripRevisions(ver));
      } else if (isHigherPriority) {
        const next = stripRevisions(ver);
        enriched += mergeSingleVersionContent(next, prev, mediaSourceByName);
        versionMap.set(ver.dateSent, next);
      } else {
        enriched += mergeSingleVersionContent(prev, ver, mediaSourceByName);
      }
    };

    for (const r of existing.revisions) {
      addVersion(r, true);
    }
    addVersion(existing, true);

    for (const r of incoming.revisions) {
      addVersion(r, false);
    }
    addVersion(incoming, false);

    const versions = Array.from(versionMap.values()).sort((a, b) =>
      a.dateSent < b.dateSent ? -1 : a.dateSent > b.dateSent ? 1 : 0,
    );

    const latest = versions[versions.length - 1];
    if (latest === undefined) {
      return { merged: existing, enriched };
    }

    const earlier = EffectArray.map(versions.slice(0, -1), (rev) => {
      rev.revisions = [];
      rev.pinDetails = undefined;
      return rev;
    });
    latest.revisions = earlier;

    // Preserve pinDetails from whichever side had it pinned
    if (latest.pinDetails === undefined && existing.pinDetails !== undefined) {
      latest.pinDetails = { ...existing.pinDetails };
    } else if (latest.pinDetails === undefined && incoming.pinDetails !== undefined) {
      latest.pinDetails = { ...incoming.pinDetails };
    }

    return { merged: latest, enriched };
  }

  const enriched = mergeSingleVersionContent(existing, incoming, mediaSourceByName);
  return { merged: existing, enriched };
};

const updateSubFingerprint = (item: ChatItem): string => {
  if (item.item.case !== "updateMessage") {
    return "";
  }
  const upd = item.item.value.update;
  switch (upd.case) {
    case "simpleUpdate":
      return `simple:${upd.value.type}`;
    case "expirationTimerChange":
      return `exp:${upd.value.expiresInMs}`;
    case "profileChange":
      return `prof:${upd.value.previousName}|${upd.value.newName}`;
    case "learnedProfileChange": {
      const pn = upd.value.previousName;
      return `lprof:${pn.case ?? "none"}:${pn.case !== undefined ? `${pn.value}` : ""}`;
    }
    case "threadMerge":
      return `tmerge:${upd.value.previousE164}`;
    case "sessionSwitchover":
      return `ssw:${upd.value.e164}`;
    case "individualCall":
      return `icall:${upd.value.callId ?? "none"}:${upd.value.type}:${upd.value.direction}:${upd.value.startedCallTimestamp}`;
    case "groupCall":
      return `gcall:${upd.value.callId ?? "none"}:${upd.value.startedCallTimestamp}`;
    case "pollTerminate":
      return `pterm:${upd.value.targetSentTimestamp}:${upd.value.question}`;
    case "pinMessage":
      return `pin:${upd.value.targetSentTimestamp}:${upd.value.authorId}`;
    case "groupChange":
      return `gchg:${toHex(toBinary(GroupChangeChatUpdateSchema, upd.value))}`;
    case undefined:
      return "unset";
  }
};

const computeBaseDedupKey = (item: ChatItem): string => {
  const originalDateSent =
    item.revisions.length > 0 ? (item.revisions[0]?.dateSent ?? item.dateSent) : item.dateSent;

  if (item.item.case === "updateMessage") {
    return `upd:${item.chatId}:${item.authorId}:${item.dateSent}:${updateSubFingerprint(item)}`;
  }

  return `msg:${item.chatId}:${item.authorId}:${originalDateSent}`;
};

const effectiveRenderTimestamp = (item: ChatItem): bigint => {
  switch (item.directionalDetails.case) {
    case "incoming":
      return item.directionalDetails.value.dateReceived > 0n
        ? item.directionalDetails.value.dateReceived
        : item.dateSent;
    case "outgoing":
      return item.directionalDetails.value.dateReceived > 0n
        ? item.directionalDetails.value.dateReceived
        : item.dateSent;
    case "directionless":
    case undefined:
      return item.dateSent;
  }
};

export interface MergeChatItemsInput {
  readonly orderedSources: ReadonlyArray<BackupSource>;
  readonly recipientIdMapBySource: ReadonlyMap<number, ReadonlyMap<bigint, bigint>>;
  readonly chatIdMapBySource: ReadonlyMap<number, ReadonlyMap<bigint, bigint>>;
  readonly validRecipientIds: ReadonlySet<bigint>;
  readonly mediaSourceByName: ReadonlyMap<string, string>;
  readonly deletedConflictPolicy: DeletedConflictPolicy;
}

export const mergeChatItems = ({
  chatIdMapBySource,
  deletedConflictPolicy,
  mediaSourceByName,
  orderedSources,
  recipientIdMapBySource,
  validRecipientIds,
}: MergeChatItemsInput): MergedChatItemsResult => {
  interface MergedRecord {
    item: ChatItem;
    readonly firstPriority: number;
    readonly firstFrameOrder: number;
  }

  const byKey = new Map<string, MergedRecord>();
  let totalInputChatItems = 0;
  let deduplicatedCount = 0;
  let droppedOrphanCount = 0;
  let mediaPointersEnriched = 0;

  for (let priority = 0; priority < orderedSources.length; priority++) {
    const source = orderedSources[priority];
    if (source === undefined) {
      continue;
    }

    const recipientMap = recipientIdMapBySource.get(source.index);
    const chatMap = chatIdMapBySource.get(source.index);
    if (recipientMap === undefined || chatMap === undefined) {
      continue;
    }

    const ctx: RemapContext = {
      recipientMap,
      chatMap,
      validRecipientIds,
    };

    // Track per-source occurrence counts so two distinct frames inside the SAME
    // backup never accidentally collapse into each other.
    const perSourceKeyCount = new Map<string, number>();

    for (let frameIdx = 0; frameIdx < source.frames.length; frameIdx++) {
      const frame = source.frames[frameIdx];
      if (frame?.item.case !== "chatItem") {
        continue;
      }
      totalInputChatItems += 1;

      const remapped = remapChatItem({ raw: frame.item.value, ctx });
      if (remapped === undefined) {
        droppedOrphanCount += 1;
        continue;
      }

      normalizeChatItemInternals(remapped);

      const baseKey = computeBaseDedupKey(remapped);
      const occurrence = perSourceKeyCount.get(baseKey) ?? 0;
      perSourceKeyCount.set(baseKey, occurrence + 1);
      const fullKey = occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`;

      const existing = byKey.get(fullKey);
      if (existing === undefined) {
        byKey.set(fullKey, {
          item: remapped,
          firstPriority: priority,
          firstFrameOrder: frameIdx,
        });
      } else {
        const result = mergeChatItemPair(
          existing.item,
          remapped,
          deletedConflictPolicy,
          mediaSourceByName,
        );
        existing.item = result.merged;
        mediaPointersEnriched += result.enriched;
        deduplicatedCount += 1;
      }
    }
  }

  // Sort globally in Signal's rendering order (effective dateReceived ascending,
  // tie-broken deterministically by dateSent, chatId, authorId, priority, frame order).
  const sortedRecords = Array.from(byKey.values()).sort((a, b) => {
    const ta = effectiveRenderTimestamp(a.item);
    const tb = effectiveRenderTimestamp(b.item);
    if (ta !== tb) {
      return ta < tb ? -1 : 1;
    }
    if (a.item.dateSent !== b.item.dateSent) {
      return a.item.dateSent < b.item.dateSent ? -1 : 1;
    }
    if (a.item.chatId !== b.item.chatId) {
      return a.item.chatId < b.item.chatId ? -1 : 1;
    }
    if (a.item.authorId !== b.item.authorId) {
      return a.item.authorId < b.item.authorId ? -1 : 1;
    }
    if (a.firstPriority !== b.firstPriority) {
      return a.firstPriority - b.firstPriority;
    }
    return a.firstFrameOrder - b.firstFrameOrder;
  });

  return {
    chatItems: EffectArray.map(sortedRecords, (r) => r.item),
    totalInputChatItems,
    deduplicatedCount,
    droppedOrphanCount,
    mediaPointersEnriched,
  };
};
