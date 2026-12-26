import { create } from "@bufbuild/protobuf";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { AccountEntropyPool } from "@signalapp/libsignal-client/dist/AccountKeys.js";
import { Array as EffectArray, Effect, FileSystem, Layer, Option, Path } from "effect";
import { SecureRandom } from "effect/crypto";

import { computeLocalBackupMediaName, sha256, toArrayBufferBytes } from "../src/domain/Bytes.js";
import { parseRecoveryKey } from "../src/domain/RecoveryKey.js";
import {
  AccountData_AccountSettings_UnreadBadgeType,
  AccountData_AccountSettingsSchema,
  AccountData_AppTheme,
  AccountData_AutoDownloadSettings_AutoDownloadOption,
  AccountData_AutoDownloadSettingsSchema,
  AccountData_CallsUseLessDataSetting,
  AccountData_PhoneNumberSharingMode,
  AccountData_SentMediaQuality,
  AccountDataSchema,
  BackupInfoSchema,
  ChatFolder_FolderType,
  ChatFolderSchema,
  ChatItem_IncomingMessageDetailsSchema,
  ChatItem_OutgoingMessageDetailsSchema,
  ChatItemSchema,
  ChatSchema,
  ChatStyle_CustomChatColorSchema,
  ChatStyleSchema,
  Contact_RegisteredSchema,
  ContactSchema,
  FilePointer_LocatorInfoSchema,
  FilePointerSchema,
  FrameSchema,
  Group_GroupAttributeBlobSchema,
  Group_GroupSnapshotSchema,
  Group_Member_Role,
  Group_MemberSchema,
  GroupSchema,
  MessageAttachment_Flag,
  MessageAttachmentSchema,
  ReactionSchema,
  RecipientSchema,
  RemoteDeletedMessageSchema,
  SelfSchema,
  SendStatus_DeliveredSchema,
  SendStatus_ReadSchema,
  SendStatus_SentSchema,
  SendStatusSchema,
  StandardMessageSchema,
  StickerPackSchema,
  TextSchema,
  type Frame,
} from "../src/proto/gen/Backups_pb.js";
import { BackupCryptoLive } from "../src/services/BackupCrypto.js";
import { BackupMerger, BackupMergerLive } from "../src/services/BackupMerger.js";
import { BackupValidator, BackupValidatorLive } from "../src/services/BackupValidator.js";
import { LocalBackupStore, LocalBackupStoreLive } from "../src/services/LocalBackupStore.js";

const AppLayer = Layer.mergeAll(BackupMergerLive, SecureRandom.layerWebCrypto).pipe(
  Layer.provideMerge(LocalBackupStoreLive),
  Layer.provideMerge(BackupValidatorLive),
  Layer.provideMerge(BackupCryptoLive),
  Layer.provideMerge(NodeServices.layer),
);

const uuid16 = (seed: number): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(16));
  out.fill(seed & 0xff);
  // Set UUID v4 version/variant bits so libsignal accepts it as a valid UUID
  out[6] = 0x40 | (seed & 0x0f);
  out[8] = 0x80 | (seed & 0x3f);
  return out;
};

const bytes32 = (seed: number): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(32));
  out.fill(seed & 0xff);
  return out;
};

const bytes64 = (seed: number): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(64));
  out.fill(seed & 0xff);
  return out;
};

describe("BackupMerger end-to-end merge & deduplication", () => {
  layer(AppLayer)("with live backup services", (it) => {
    it.effect(
      "merges two multi-device backups with distinct IDs, edits, reactions, attachments, groups, colors, and passes libsignal validation",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const store = yield* LocalBackupStore;
          const merger = yield* BackupMerger;
          const validator = yield* BackupValidator;
          const random = yield* SecureRandom.SecureRandom;

          const rootTmp = yield* fs.makeTempDirectoryScoped({ prefix: "signal-merge-e2e-" });
          const dirA = path.join(rootTmp, "BackupA");
          const dirB = path.join(rootTmp, "BackupB");
          const dirMerged = path.join(rootTmp, "Merged");

          const keyA = yield* parseRecoveryKey(AccountEntropyPool.generate());
          // Use a DIFFERENT recovery key for Backup B to verify key-rotation merging too!
          const keyB = yield* parseRecoveryKey(AccountEntropyPool.generate());
          const backupIdARaw = yield* random.randomBytes(16);
          const backupIdBRaw = yield* random.randomBytes(16);
          const mediaRootKeyRaw = yield* random.randomBytes(32);
          const mediaRootKeyBRaw = yield* random.randomBytes(32);
          const backupIdA = toArrayBufferBytes(backupIdARaw);
          const backupIdB = toArrayBufferBytes(backupIdBRaw);
          const mediaRootKey = toArrayBufferBytes(mediaRootKeyRaw);
          const mediaRootKeyB = toArrayBufferBytes(mediaRootKeyBRaw);
          const selfProfileKey = bytes32(0x11);

          const aliceAci = uuid16(0x21);
          const bobAci = uuid16(0x22);
          const carolAci = uuid16(0x23);
          const groupMasterKey = bytes32(0x31);
          const stickerPackA = uuid16(0x41);
          const stickerPackKeyA = bytes32(0x42);

          // Prepare two distinct local attachment blobs
          const attPlainHashShared = sha256(new TextEncoder().encode("shared-photo-bytes"));
          const attLocalKeyB = bytes64(0x71);
          const attMediaNameB = computeLocalBackupMediaName({
            plaintextHash: attPlainHashShared,
            localKey: attLocalKeyB,
          });
          const attBlobBPath = path.join(rootTmp, "blobB");
          yield* fs.writeFile(attBlobBPath, new Uint8Array(128).fill(0x5b));

          const attPlainHashOnlyA = sha256(new TextEncoder().encode("only-on-device-a"));
          const attLocalKeyA = bytes64(0x72);
          const attMediaNameA = computeLocalBackupMediaName({
            plaintextHash: attPlainHashOnlyA,
            localKey: attLocalKeyA,
          });
          const attBlobAPath = path.join(rootTmp, "blobA");
          yield* fs.writeFile(attBlobAPath, new Uint8Array(96).fill(0x5a));

          // --- Backup A (newer / primary, backupTimeMs = 1_750_000_200_000) ---
          // Recipient IDs in A: 1=Self, 10=Alice(aci+e164), 20=Bob(aci+e164), 30=Group(v3)
          // Chat IDs in A: 100=Alice, 300=Group
          const infoA = create(BackupInfoSchema, {
            version: 1n,
            backupTimeMs: 1_750_000_200_000n,
            mediaRootBackupKey: mediaRootKey,
            currentAppVersion: "Desktop 8.39.3",
            firstAppVersion: "Desktop 8.0.0",
          });

          const framesA: Array<Frame> = [
            create(FrameSchema, {
              item: {
                case: "account",
                value: create(AccountDataSchema, {
                  profileKey: selfProfileKey,
                  givenName: "PrimaryUser",
                  accountSettings: create(AccountData_AccountSettingsSchema, {
                    phoneNumberSharingMode: AccountData_PhoneNumberSharingMode.NOBODY,
                    defaultSentMediaQuality: AccountData_SentMediaQuality.STANDARD,
                    appTheme: AccountData_AppTheme.SYSTEM,
                    callsUseLessDataSetting: AccountData_CallsUseLessDataSetting.NEVER,
                    unreadBadgeType: AccountData_AccountSettings_UnreadBadgeType.UNREAD_MESSAGES,
                    autoDownloadSettings: create(AccountData_AutoDownloadSettingsSchema, {
                      images: AccountData_AutoDownloadSettings_AutoDownloadOption.WIFI,
                      audio: AccountData_AutoDownloadSettings_AutoDownloadOption.WIFI,
                      video: AccountData_AutoDownloadSettings_AutoDownloadOption.WIFI,
                      documents: AccountData_AutoDownloadSettings_AutoDownloadOption.WIFI,
                    }),
                    customChatColors: [
                      create(ChatStyle_CustomChatColorSchema, {
                        id: 1n,
                        color: { case: "solid", value: 0xff112233 },
                      }),
                    ],
                  }),
                }),
              },
            }),
            create(FrameSchema, {
              item: {
                case: "recipient",
                value: create(RecipientSchema, {
                  id: 1n,
                  destination: { case: "self", value: create(SelfSchema, {}) },
                }),
              },
            }),
            create(FrameSchema, {
              item: {
                case: "recipient",
                value: create(RecipientSchema, {
                  id: 10n,
                  destination: {
                    case: "contact",
                    value: create(ContactSchema, {
                      aci: aliceAci,
                      e164: 15551110001n,
                      profileKey: bytes32(0x51),
                      profileGivenName: "Alice",
                      registration: {
                        case: "registered",
                        value: create(Contact_RegisteredSchema, {}),
                      },
                    }),
                  },
                }),
              },
            }),
            create(FrameSchema, {
              item: {
                case: "recipient",
                value: create(RecipientSchema, {
                  id: 20n,
                  destination: {
                    case: "contact",
                    value: create(ContactSchema, {
                      aci: bobAci,
                      e164: 15551110002n,
                      profileGivenName: "Bob",
                      registration: {
                        case: "registered",
                        value: create(Contact_RegisteredSchema, {}),
                      },
                    }),
                  },
                }),
              },
            }),
            create(FrameSchema, {
              item: {
                case: "recipient",
                value: create(RecipientSchema, {
                  id: 30n,
                  destination: {
                    case: "group",
                    value: create(GroupSchema, {
                      masterKey: groupMasterKey,
                      whitelisted: true,
                      snapshot: create(Group_GroupSnapshotSchema, {
                        version: 3,
                        title: create(Group_GroupAttributeBlobSchema, {
                          content: { case: "title", value: "Old Group Name" },
                        }),
                        members: [
                          create(Group_MemberSchema, {
                            userId: aliceAci,
                            role: Group_Member_Role.ADMINISTRATOR,
                          }),
                        ],
                      }),
                    }),
                  },
                }),
              },
            }),
            // Installed sticker pack in A
            create(FrameSchema, {
              item: {
                case: "installedStickerPack",
                value: create(StickerPackSchema, {
                  packId: stickerPackA,
                  packKey: stickerPackKeyA,
                }),
              },
            }),
            // Chats in A (Alice pinned at 1, customColorId 1)
            create(FrameSchema, {
              item: {
                case: "chat",
                value: create(ChatSchema, {
                  id: 100n,
                  recipientId: 10n,
                  pinnedOrder: 1,
                  style: create(ChatStyleSchema, {
                    bubbleColor: { case: "customColorId", value: 1n },
                  }),
                }),
              },
            }),
            create(FrameSchema, {
              item: {
                case: "chat",
                value: create(ChatSchema, {
                  id: 300n,
                  recipientId: 30n,
                }),
              },
            }),
            // ChatFolder ALL in A
            create(FrameSchema, {
              item: {
                case: "chatFolder",
                value: create(ChatFolderSchema, {
                  id: uuid16(0x61),
                  name: "",
                  folderType: ChatFolder_FolderType.ALL,
                  showMutedChats: true,
                  includeAllIndividualChats: true,
                  includeAllGroupChats: true,
                }),
              },
            }),
            // Message M1 (T=1000): Shared msg — unread on A, Bob reacted 👍, attachment WITHOUT localKey on A!
            create(FrameSchema, {
              item: {
                case: "chatItem",
                value: create(ChatItemSchema, {
                  chatId: 100n,
                  authorId: 10n,
                  dateSent: 1_750_000_001_000n,
                  directionalDetails: {
                    case: "incoming",
                    value: create(ChatItem_IncomingMessageDetailsSchema, {
                      dateReceived: 1_750_000_001_100n,
                      read: false,
                      sealedSender: false,
                    }),
                  },
                  item: {
                    case: "standardMessage",
                    value: create(StandardMessageSchema, {
                      text: create(TextSchema, { body: "Check out this photo!" }),
                      attachments: [
                        create(MessageAttachmentSchema, {
                          flag: MessageAttachment_Flag.NONE,
                          wasDownloaded: false,
                          pointer: create(FilePointerSchema, {
                            contentType: "image/jpeg",
                            locatorInfo: create(FilePointer_LocatorInfoSchema, {
                              key: bytes64(0x90),
                              size: 128,
                              integrityCheck: {
                                case: "plaintextHash",
                                value: attPlainHashShared,
                              },
                              // No localKey on Device A!
                            }),
                          }),
                        }),
                      ],
                      reactions: [
                        create(ReactionSchema, {
                          emoji: "👍",
                          authorId: 20n,
                          sentTimestamp: 1_750_000_001_500n,
                          sortOrder: 1n,
                        }),
                      ],
                    }),
                  },
                }),
              },
            }),
            // Message M2 (T=2000): Only on A, has attachment with localKeyA
            create(FrameSchema, {
              item: {
                case: "chatItem",
                value: create(ChatItemSchema, {
                  chatId: 100n,
                  authorId: 1n,
                  dateSent: 1_750_000_002_000n,
                  directionalDetails: {
                    case: "outgoing",
                    value: create(ChatItem_OutgoingMessageDetailsSchema, {
                      dateReceived: 1_750_000_002_000n,
                      sendStatus: [
                        create(SendStatusSchema, {
                          recipientId: 10n,
                          timestamp: 1_750_000_002_100n,
                          deliveryStatus: {
                            case: "sent",
                            value: create(SendStatus_SentSchema, { sealedSender: true }),
                          },
                        }),
                      ],
                    }),
                  },
                  item: {
                    case: "standardMessage",
                    value: create(StandardMessageSchema, {
                      text: create(TextSchema, { body: "Only on Device A" }),
                      attachments: [
                        create(MessageAttachmentSchema, {
                          flag: MessageAttachment_Flag.NONE,
                          wasDownloaded: true,
                          pointer: create(FilePointerSchema, {
                            contentType: "image/png",
                            locatorInfo: create(FilePointer_LocatorInfoSchema, {
                              key: bytes64(0x91),
                              size: 96,
                              integrityCheck: {
                                case: "plaintextHash",
                                value: attPlainHashOnlyA,
                              },
                              localKey: attLocalKeyA,
                            }),
                          }),
                        }),
                      ],
                    }),
                  },
                }),
              },
            }),
            // Message M3 (T=3000): Un-edited original on A; edited on B!
            create(FrameSchema, {
              item: {
                case: "chatItem",
                value: create(ChatItemSchema, {
                  chatId: 100n,
                  authorId: 10n,
                  dateSent: 1_750_000_003_000n,
                  directionalDetails: {
                    case: "incoming",
                    value: create(ChatItem_IncomingMessageDetailsSchema, {
                      dateReceived: 1_750_000_003_050n,
                      read: true,
                      sealedSender: true,
                    }),
                  },
                  item: {
                    case: "standardMessage",
                    value: create(StandardMessageSchema, {
                      text: create(TextSchema, { body: "Helpo" }),
                    }),
                  },
                }),
              },
            }),
            // Message M4 (T=4000): Remote-deleted in newer Backup A, still present in older Backup B
            create(FrameSchema, {
              item: {
                case: "chatItem",
                value: create(ChatItemSchema, {
                  chatId: 100n,
                  authorId: 10n,
                  dateSent: 1_750_000_004_000n,
                  directionalDetails: {
                    case: "incoming",
                    value: create(ChatItem_IncomingMessageDetailsSchema, {
                      dateReceived: 1_750_000_004_050n,
                      read: true,
                      sealedSender: true,
                    }),
                  },
                  item: {
                    case: "remoteDeletedMessage",
                    value: create(RemoteDeletedMessageSchema, {}),
                  },
                }),
              },
            }),
          ];

          yield* store.writeLocalBackup({
            outputBaseDir: dirA,
            snapshotName: "signal-backup-2026-12-26-05-00-00",
            recoveryKey: keyA,
            backupId: backupIdA,
            info: infoA,
            frames: framesA,
            mediaSourceByName: new Map([[attMediaNameA, attBlobAPath]]),
            referencedMediaNames: new Set([attMediaNameA]),
            validateOutput: true,
          });

          // --- Backup B (older, backupTimeMs = 1_750_000_100_000) ---
          // Deliberately DIFFERENT recipient IDs & chat IDs:
          // 5=Self, 51=Alice(ONLY e164, no ACI!), 52=Bob(aci), 53=Carol(aci + SAME e164 as Bob to test conflict!), 54=Group(v7!)
          const infoB = create(BackupInfoSchema, {
            version: 1n,
            backupTimeMs: 1_750_000_100_000n,
            mediaRootBackupKey: mediaRootKeyB,
            currentAppVersion: "Android 7.50.0",
            firstAppVersion: "Android 7.0.0",
          });

          const framesB: Array<Frame> = [
            create(FrameSchema, {
              item: {
                case: "account",
                value: create(AccountDataSchema, {
                  profileKey: selfProfileKey,
                  givenName: "OlderName",
                  bioText: "Recovered Bio From B",
                  accountSettings: create(AccountData_AccountSettingsSchema, {
                    phoneNumberSharingMode: AccountData_PhoneNumberSharingMode.NOBODY,
                    defaultSentMediaQuality: AccountData_SentMediaQuality.STANDARD,
                    appTheme: AccountData_AppTheme.SYSTEM,
                    callsUseLessDataSetting: AccountData_CallsUseLessDataSetting.NEVER,
                    unreadBadgeType: AccountData_AccountSettings_UnreadBadgeType.UNREAD_MESSAGES,
                    autoDownloadSettings: create(AccountData_AutoDownloadSettingsSchema, {
                      images: AccountData_AutoDownloadSettings_AutoDownloadOption.WIFI,
                      audio: AccountData_AutoDownloadSettings_AutoDownloadOption.WIFI,
                      video: AccountData_AutoDownloadSettings_AutoDownloadOption.WIFI,
                      documents: AccountData_AutoDownloadSettings_AutoDownloadOption.WIFI,
                    }),
                    customChatColors: [
                      create(ChatStyle_CustomChatColorSchema, {
                        id: 1n, // Same ID as A, DIFFERENT color! Must remap to 2n!
                        color: { case: "solid", value: 0xffaabbcc },
                      }),
                    ],
                  }),
                }),
              },
            }),
            create(FrameSchema, {
              item: {
                case: "recipient",
                value: create(RecipientSchema, {
                  id: 5n,
                  destination: { case: "self", value: create(SelfSchema, {}) },
                }),
              },
            }),
            // Alice known only by E164 on Device B — must unify with Alice(10n) from A!
            create(FrameSchema, {
              item: {
                case: "recipient",
                value: create(RecipientSchema, {
                  id: 51n,
                  destination: {
                    case: "contact",
                    value: create(ContactSchema, {
                      e164: 15551110001n,
                      note: "Alice note from B",
                      registration: {
                        case: "registered",
                        value: create(Contact_RegisteredSchema, {}),
                      },
                    }),
                  },
                }),
              },
            }),
            create(FrameSchema, {
              item: {
                case: "recipient",
                value: create(RecipientSchema, {
                  id: 52n,
                  destination: {
                    case: "contact",
                    value: create(ContactSchema, {
                      aci: bobAci,
                      registration: {
                        case: "registered",
                        value: create(Contact_RegisteredSchema, {}),
                      },
                    }),
                  },
                }),
              },
            }),
            // Carol has a DIFFERENT ACI but stale duplicate E164 matching Bob's E164 —
            // merger must strip Carol's stale E164 so libsignal validator accepts it!
            create(FrameSchema, {
              item: {
                case: "recipient",
                value: create(RecipientSchema, {
                  id: 53n,
                  destination: {
                    case: "contact",
                    value: create(ContactSchema, {
                      aci: carolAci,
                      e164: 15551110002n,
                      profileGivenName: "Carol",
                      registration: {
                        case: "registered",
                        value: create(Contact_RegisteredSchema, {}),
                      },
                    }),
                  },
                }),
              },
            }),
            // Group with NEWER snapshot version 7!
            create(FrameSchema, {
              item: {
                case: "recipient",
                value: create(RecipientSchema, {
                  id: 54n,
                  destination: {
                    case: "group",
                    value: create(GroupSchema, {
                      masterKey: groupMasterKey,
                      whitelisted: true,
                      snapshot: create(Group_GroupSnapshotSchema, {
                        version: 7,
                        title: create(Group_GroupAttributeBlobSchema, {
                          content: { case: "title", value: "Updated Group Name v7" },
                        }),
                        members: [
                          create(Group_MemberSchema, {
                            userId: aliceAci,
                            role: Group_Member_Role.ADMINISTRATOR,
                          }),
                          create(Group_MemberSchema, {
                            userId: bobAci,
                            role: Group_Member_Role.DEFAULT,
                          }),
                        ],
                      }),
                    }),
                  },
                }),
              },
            }),
            // Same stickerPackA marked hidden in B — installed in A must take precedence!
            create(FrameSchema, {
              item: {
                case: "hiddenStickerPack",
                value: create(StickerPackSchema, {
                  packId: stickerPackA,
                  packKey: stickerPackKeyA,
                }),
              },
            }),
            // Chats in B: Alice (501), Carol (503, ALSO pinnedOrder=1 + customColorId=1n!)
            create(FrameSchema, {
              item: {
                case: "chat",
                value: create(ChatSchema, {
                  id: 501n,
                  recipientId: 51n,
                }),
              },
            }),
            create(FrameSchema, {
              item: {
                case: "chat",
                value: create(ChatSchema, {
                  id: 503n,
                  recipientId: 53n,
                  pinnedOrder: 1,
                  style: create(ChatStyleSchema, {
                    bubbleColor: { case: "customColorId", value: 1n },
                  }),
                }),
              },
            }),
            // M1 duplicate on B: READ, newer Bob reaction 🔥 + Carol reaction ❤️, AND localKeyB on disk!
            create(FrameSchema, {
              item: {
                case: "chatItem",
                value: create(ChatItemSchema, {
                  chatId: 501n,
                  authorId: 51n,
                  dateSent: 1_750_000_001_000n,
                  directionalDetails: {
                    case: "incoming",
                    value: create(ChatItem_IncomingMessageDetailsSchema, {
                      dateReceived: 1_750_000_001_050n,
                      read: true,
                      sealedSender: true,
                    }),
                  },
                  item: {
                    case: "standardMessage",
                    value: create(StandardMessageSchema, {
                      text: create(TextSchema, { body: "Check out this photo!" }),
                      attachments: [
                        create(MessageAttachmentSchema, {
                          flag: MessageAttachment_Flag.NONE,
                          wasDownloaded: true,
                          pointer: create(FilePointerSchema, {
                            contentType: "image/jpeg",
                            locatorInfo: create(FilePointer_LocatorInfoSchema, {
                              key: bytes64(0x90),
                              size: 128,
                              integrityCheck: {
                                case: "plaintextHash",
                                value: attPlainHashShared,
                              },
                              localKey: attLocalKeyB,
                            }),
                          }),
                        }),
                      ],
                      reactions: [
                        create(ReactionSchema, {
                          emoji: "🔥",
                          authorId: 52n,
                          sentTimestamp: 1_750_000_001_900n,
                          sortOrder: 2n,
                        }),
                        create(ReactionSchema, {
                          emoji: "❤️",
                          authorId: 53n,
                          sentTimestamp: 1_750_000_001_800n,
                          sortOrder: 3n,
                        }),
                      ],
                    }),
                  },
                }),
              },
            }),
            // M2 duplicate on B with READ sendStatus (higher progress than SENT on A!)
            create(FrameSchema, {
              item: {
                case: "chatItem",
                value: create(ChatItemSchema, {
                  chatId: 501n,
                  authorId: 5n,
                  dateSent: 1_750_000_002_000n,
                  directionalDetails: {
                    case: "outgoing",
                    value: create(ChatItem_OutgoingMessageDetailsSchema, {
                      dateReceived: 1_750_000_002_000n,
                      sendStatus: [
                        create(SendStatusSchema, {
                          recipientId: 51n,
                          timestamp: 1_750_000_002_500n,
                          deliveryStatus: {
                            case: "read",
                            value: create(SendStatus_ReadSchema, { sealedSender: true }),
                          },
                        }),
                      ],
                    }),
                  },
                  item: {
                    case: "standardMessage",
                    value: create(StandardMessageSchema, {
                      text: create(TextSchema, { body: "Only on Device A" }),
                    }),
                  },
                }),
              },
            }),
            // M3 on B: Edited version at T=3500 with revision [T=3000]!
            create(FrameSchema, {
              item: {
                case: "chatItem",
                value: create(ChatItemSchema, {
                  chatId: 501n,
                  authorId: 51n,
                  dateSent: 1_750_000_003_500n,
                  directionalDetails: {
                    case: "incoming",
                    value: create(ChatItem_IncomingMessageDetailsSchema, {
                      dateReceived: 1_750_000_003_050n,
                      read: true,
                      sealedSender: true,
                    }),
                  },
                  revisions: [
                    create(ChatItemSchema, {
                      chatId: 501n,
                      authorId: 51n,
                      dateSent: 1_750_000_003_000n,
                      directionalDetails: {
                        case: "incoming",
                        value: create(ChatItem_IncomingMessageDetailsSchema, {
                          dateReceived: 1_750_000_003_050n,
                          read: true,
                          sealedSender: true,
                        }),
                      },
                      item: {
                        case: "standardMessage",
                        value: create(StandardMessageSchema, {
                          text: create(TextSchema, { body: "Helpo" }),
                        }),
                      },
                    }),
                  ],
                  item: {
                    case: "standardMessage",
                    value: create(StandardMessageSchema, {
                      text: create(TextSchema, { body: "Hello" }),
                    }),
                  },
                }),
              },
            }),
            // M4 on B: Still present (before remote delete)
            create(FrameSchema, {
              item: {
                case: "chatItem",
                value: create(ChatItemSchema, {
                  chatId: 501n,
                  authorId: 51n,
                  dateSent: 1_750_000_004_000n,
                  directionalDetails: {
                    case: "incoming",
                    value: create(ChatItem_IncomingMessageDetailsSchema, {
                      dateReceived: 1_750_000_004_050n,
                      read: true,
                      sealedSender: true,
                    }),
                  },
                  item: {
                    case: "standardMessage",
                    value: create(StandardMessageSchema, {
                      text: create(TextSchema, { body: "This was later deleted" }),
                    }),
                  },
                }),
              },
            }),
            // M5 on B: Unique message with Carol
            create(FrameSchema, {
              item: {
                case: "chatItem",
                value: create(ChatItemSchema, {
                  chatId: 503n,
                  authorId: 53n,
                  dateSent: 1_750_000_005_000n,
                  directionalDetails: {
                    case: "incoming",
                    value: create(ChatItem_IncomingMessageDetailsSchema, {
                      dateReceived: 1_750_000_005_100n,
                      read: false,
                      sealedSender: true,
                    }),
                  },
                  item: {
                    case: "standardMessage",
                    value: create(StandardMessageSchema, {
                      text: create(TextSchema, { body: "Hi from Carol on Device B" }),
                    }),
                  },
                }),
              },
            }),
            // M6 on B: Outgoing delivered message to Carol
            create(FrameSchema, {
              item: {
                case: "chatItem",
                value: create(ChatItemSchema, {
                  chatId: 503n,
                  authorId: 5n,
                  dateSent: 1_750_000_006_000n,
                  directionalDetails: {
                    case: "outgoing",
                    value: create(ChatItem_OutgoingMessageDetailsSchema, {
                      dateReceived: 1_750_000_006_000n,
                      sendStatus: [
                        create(SendStatusSchema, {
                          recipientId: 53n,
                          timestamp: 1_750_000_006_100n,
                          deliveryStatus: {
                            case: "delivered",
                            value: create(SendStatus_DeliveredSchema, { sealedSender: true }),
                          },
                        }),
                      ],
                    }),
                  },
                  item: {
                    case: "standardMessage",
                    value: create(StandardMessageSchema, {
                      text: create(TextSchema, { body: "Hey Carol!" }),
                    }),
                  },
                }),
              },
            }),
          ];

          yield* store.writeLocalBackup({
            outputBaseDir: dirB,
            snapshotName: "signal-backup-2026-12-26-04-00-00",
            recoveryKey: keyB,
            backupId: backupIdB,
            info: infoB,
            frames: framesB,
            mediaSourceByName: new Map([[attMediaNameB, attBlobBPath]]),
            referencedMediaNames: new Set([attMediaNameB]),
            validateOutput: true,
          });

          // --- Perform full merge ---
          const summary = yield* merger.merge({
            inputs: [
              { path: dirA, recoveryKey: keyA },
              { path: dirB, recoveryKey: keyB },
            ],
            outputBaseDir: dirMerged,
            snapshotName: "signal-backup-2026-12-26-06-00-00",
          });

          // Primary auto-selected as Backup A (newer timestamp)
          assert.strictEqual(summary.primarySourceIndex, 0);
          // Recipients: Self, Alice, Bob, Carol, Group = 5 (from 4 + 5 = 9)
          assert.strictEqual(summary.mergedRecipients, 5);
          // Chats: Alice, Carol, Group = 3 (from 2 + 2 = 4)
          assert.strictEqual(summary.mergedChats, 3);
          // Messages: M1, M2, M3(edited), M4(deleted), M5, M6 = 6 (from 4 + 6 = 10, deduplicated 4!)
          assert.strictEqual(summary.mergedChatItems, 6);
          assert.strictEqual(summary.deduplicatedChatItems, 4);
          // Both local attachments (A's unique + B's enriched!) copied, 0 missing
          assert.strictEqual(summary.mediaFilesCopied, 2);
          assert.strictEqual(summary.mediaFilesMissing, 0);
          assert.strictEqual(summary.mediaPointersEnriched, 1);

          // Reload merged backup with primary keyA and inspect every merged invariant!
          const reloaded = yield* store.loadBackupSource(dirMerged, keyA, 0);
          const validation = yield* validator.validateEncryptedFile(
            reloaded.snapshot.mainFilePath,
            keyA,
            reloaded.backupId,
          );
          assert.isTrue(
            validation.ok,
            validation.errorMessage ?? "merged backup must pass libsignal",
          );

          // Verify AccountData kept primary name, recovered bioText from B, and merged 2 custom colors
          const account =
            reloaded.frames[0]?.item.case === "account" ? reloaded.frames[0].item.value : undefined;
          assert.isDefined(account);
          assert.strictEqual(account.givenName, "PrimaryUser");
          assert.strictEqual(account.bioText, "Recovered Bio From B");
          assert.strictEqual(account.accountSettings?.customChatColors.length, 2);

          // Verify installed sticker pack won over hidden sticker pack
          assert.strictEqual(
            EffectArray.filter(reloaded.frames, (f) => f.item.case === "installedStickerPack")
              .length,
            1,
          );
          assert.strictEqual(
            EffectArray.filter(reloaded.frames, (f) => f.item.case === "hiddenStickerPack").length,
            0,
          );

          // Verify Group kept newer snapshot v7
          const groupFrameOpt = EffectArray.findFirst(
            reloaded.frames,
            (f) => f.item.case === "recipient" && f.item.value.destination.case === "group",
          );
          assert.isTrue(Option.isSome(groupFrameOpt));
          if (Option.isSome(groupFrameOpt)) {
            const groupFrame = groupFrameOpt.value;
            if (
              groupFrame.item.case === "recipient" &&
              groupFrame.item.value.destination.case === "group"
            ) {
              assert.strictEqual(groupFrame.item.value.destination.value.snapshot?.version, 7);
              assert.strictEqual(
                groupFrame.item.value.destination.value.snapshot?.title?.content.case === "title"
                  ? groupFrame.item.value.destination.value.snapshot.title.content.value
                  : "",
                "Updated Group Name v7",
              );
            }
          }

          // Verify pinned orders are unique [1, 2]
          const pinnedOrders = EffectArray.map(
            EffectArray.filter(
              reloaded.frames,
              (f) => f.item.case === "chat" && f.item.value.pinnedOrder !== undefined,
            ),
            (f) => (f.item.case === "chat" ? f.item.value.pinnedOrder : undefined),
          ).sort();
          assert.deepStrictEqual(pinnedOrders, [1, 2]);

          // Verify merged ChatItems
          const chatItems = EffectArray.filter(
            EffectArray.map(
              EffectArray.filter(reloaded.frames, (f) => f.item.case === "chatItem"),
              (f) => (f.item.case === "chatItem" ? f.item.value : undefined),
            ),
            (x) => x !== undefined,
          );

          // M1: read=true, 2 reactions (Bob=🔥, Carol=❤️), enriched localKeyB
          const m1 = Option.getOrUndefined(
            EffectArray.findFirst(chatItems, (c) => c.dateSent === 1_750_000_001_000n),
          );
          assert.isDefined(m1);
          assert.isTrue(
            m1.directionalDetails.case === "incoming" && m1.directionalDetails.value.read,
          );
          if (m1.item.case === "standardMessage") {
            assert.strictEqual(m1.item.value.reactions.length, 2);
            assert.isTrue(EffectArray.some(m1.item.value.reactions, (r) => r.emoji === "🔥"));
            assert.isTrue(EffectArray.some(m1.item.value.reactions, (r) => r.emoji === "❤️"));
            assert.isDefined(m1.item.value.attachments[0]?.pointer?.locatorInfo?.localKey);
          }

          // M2: outgoing sendStatus upgraded from SENT to READ
          const m2 = Option.getOrUndefined(
            EffectArray.findFirst(chatItems, (c) => c.dateSent === 1_750_000_002_000n),
          );
          assert.isDefined(m2);
          if (m2.directionalDetails.case === "outgoing") {
            assert.strictEqual(
              m2.directionalDetails.value.sendStatus[0]?.deliveryStatus.case,
              "read",
            );
          }

          // M3: collapsed into single edited message at T=3500 with 1 revision at T=3000
          const m3 = Option.getOrUndefined(
            EffectArray.findFirst(chatItems, (c) => c.dateSent === 1_750_000_003_500n),
          );
          assert.isDefined(m3);
          assert.strictEqual(m3.revisions.length, 1);
          assert.strictEqual(m3.revisions[0]?.dateSent, 1_750_000_003_000n);
          assert.isTrue(
            Option.isNone(
              EffectArray.findFirst(chatItems, (c) => c.dateSent === 1_750_000_003_000n),
            ),
          );

          // M4: newest-wins keeps RemoteDeletedMessage
          const m4 = Option.getOrUndefined(
            EffectArray.findFirst(chatItems, (c) => c.dateSent === 1_750_000_004_000n),
          );
          assert.isDefined(m4);
          assert.strictEqual(m4.item.case, "remoteDeletedMessage");

          // Re-run with preserve-content policy and verify M4 keeps text!
          const dirPreserve = path.join(rootTmp, "MergedPreserve");
          yield* merger.merge({
            inputs: [
              { path: dirA, recoveryKey: keyA },
              { path: dirB, recoveryKey: keyB },
            ],
            outputBaseDir: dirPreserve,
            snapshotName: "signal-backup-2026-12-26-06-00-01",
            options: { deletedConflictPolicy: "preserve-content" },
          });
          const reloadedPreserve = yield* store.loadBackupSource(dirPreserve, keyA, 0);
          const m4Preserved = Option.getOrUndefined(
            EffectArray.findFirst(
              reloadedPreserve.frames,
              (f) => f.item.case === "chatItem" && f.item.value.dateSent === 1_750_000_004_000n,
            ),
          );
          assert.isDefined(m4Preserved);
          assert.strictEqual(
            m4Preserved.item.case === "chatItem" ? m4Preserved.item.value.item.case : "",
            "standardMessage",
          );
        }).pipe(Effect.scoped),
    );
  });
});
