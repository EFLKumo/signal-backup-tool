import type { Redacted } from "effect";

import type { BackupInfo, Frame } from "../proto/gen/Backups_pb.js";
import type { RecoveryKey } from "./RecoveryKey.js";

export const BACKUP_PROTO_VERSION = 1n;
export const LOCAL_BACKUP_METADATA_VERSION = 1;

export interface ResolvedBackupSnapshot {
  readonly inputPath: string;
  readonly snapshotDir: string;
  readonly backupsBaseDir: string;
  readonly mainFilePath: string;
  readonly metadataFilePath: string;
  readonly filesManifestPath: string;
  readonly mediaFilesDir: string;
}

export interface BackupSource {
  readonly index: number;
  readonly snapshot: ResolvedBackupSnapshot;
  readonly recoveryKey: Redacted.Redacted<RecoveryKey>;
  readonly backupId: Uint8Array<ArrayBuffer>;
  readonly mainBytes: number;
  readonly info: BackupInfo;
  readonly frames: ReadonlyArray<Frame>;
  readonly manifestMediaNames: ReadonlySet<string>;
  readonly availableMediaFiles: ReadonlyMap<string, string>;
}

export interface BackupStats {
  readonly totalFrames: number;
  readonly recipients: number;
  readonly contacts: number;
  readonly groups: number;
  readonly distributionLists: number;
  readonly callLinks: number;
  readonly chats: number;
  readonly chatItems: number;
  readonly installedStickerPacks: number;
  readonly hiddenStickerPacks: number;
  readonly favoriteStickers: number;
  readonly adHocCalls: number;
  readonly notificationProfiles: number;
  readonly chatFolders: number;
  readonly referencedMediaFiles: number;
  readonly availableMediaFiles: number;
  readonly missingMediaFiles: number;
}

export interface MergeSummary {
  readonly inputCount: number;
  readonly primarySourceIndex: number;
  readonly outputSnapshotDir: string;
  readonly outputBaseDir: string;
  readonly totalInputChatItems: number;
  readonly mergedChatItems: number;
  readonly deduplicatedChatItems: number;
  readonly totalInputRecipients: number;
  readonly mergedRecipients: number;
  readonly totalInputChats: number;
  readonly mergedChats: number;
  readonly mediaFilesCopied: number;
  readonly mediaFilesMissing: number;
  readonly mediaPointersEnriched: number;
  readonly validationUnknownFields: ReadonlyArray<string>;
  readonly outputStats: BackupStats;
}

export interface InspectionReport {
  readonly snapshotDir: string;
  readonly mainBytes: number;
  readonly version: bigint;
  readonly backupTimeMs: bigint;
  readonly currentAppVersion: string;
  readonly firstAppVersion: string;
  readonly backupIdHex: string;
  readonly validationOk: boolean;
  readonly validationError: string | null;
  readonly unknownFieldMessages: ReadonlyArray<string>;
  readonly stats: BackupStats;
}

export type DeletedConflictPolicy = "newest-wins" | "preserve-content";

export interface MergeOptions {
  readonly primaryIndex?: number;
  readonly deletedConflictPolicy?: DeletedConflictPolicy;
  readonly backupTimeMs?: bigint;
  readonly appVersion?: string;
}
