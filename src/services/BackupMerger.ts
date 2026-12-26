import { Clock, Context, Effect, Layer } from "effect";
import type { Redacted } from "effect";

import type { InspectionReport, MergeOptions, MergeSummary } from "../domain/BackupTypes.js";
import { toHex } from "../domain/Bytes.js";
import type { RecoveryKey } from "../domain/RecoveryKey.js";
import { computeBackupStats } from "../domain/Stats.js";
import type { SignalBackupError } from "../errors.js";
import { mergeBackupSources } from "../merge/MergeEngine.js";
import { BackupValidator } from "./BackupValidator.js";
import { LocalBackupStore } from "./LocalBackupStore.js";

export interface MergeInputSpec {
  readonly path: string;
  readonly recoveryKey: Redacted.Redacted<RecoveryKey>;
}

export interface MergeCommandRequest {
  readonly inputs: ReadonlyArray<MergeInputSpec>;
  readonly outputBaseDir: string;
  readonly outputRecoveryKey?: Redacted.Redacted<RecoveryKey>;
  readonly snapshotName?: string;
  readonly options?: MergeOptions;
  readonly dryRun?: boolean;
}

export interface BackupMergerService {
  readonly inspect: (
    inputPath: string,
    recoveryKey: Redacted.Redacted<RecoveryKey>,
  ) => Effect.Effect<InspectionReport, SignalBackupError>;

  readonly validate: (
    inputPath: string,
    recoveryKey: Redacted.Redacted<RecoveryKey>,
  ) => Effect.Effect<
    {
      readonly snapshotDir: string;
      readonly ok: boolean;
      readonly errorMessage: string | null;
      readonly unknownFieldMessages: ReadonlyArray<string>;
    },
    SignalBackupError
  >;

  readonly merge: (request: MergeCommandRequest) => Effect.Effect<MergeSummary, SignalBackupError>;
}

export class BackupMerger extends Context.Service<BackupMerger, BackupMergerService>()(
  "signal-backup-merger/services/BackupMerger",
) {}

export const BackupMergerLive: Layer.Layer<
  BackupMerger,
  never,
  LocalBackupStore | BackupValidator
> = Layer.effect(
  BackupMerger,
  Effect.gen(function* () {
    const store = yield* LocalBackupStore;
    const validator = yield* BackupValidator;

    const inspect = Effect.fn("BackupMerger.inspect")(function* (
      inputPath: string,
      recoveryKey: Redacted.Redacted<RecoveryKey>,
    ): Effect.fn.Return<InspectionReport, SignalBackupError> {
      const source = yield* store.loadBackupSource(inputPath, recoveryKey, 0);
      const validation = yield* validator.validateEncryptedFile(
        source.snapshot.mainFilePath,
        recoveryKey,
        source.backupId,
      );
      const stats = computeBackupStats({
        frames: source.frames,
        availableMediaFiles: source.availableMediaFiles,
      });

      return {
        snapshotDir: source.snapshot.snapshotDir,
        mainBytes: source.mainBytes,
        version: source.info.version,
        backupTimeMs: source.info.backupTimeMs,
        currentAppVersion: source.info.currentAppVersion,
        firstAppVersion: source.info.firstAppVersion,
        backupIdHex: toHex(source.backupId),
        validationOk: validation.ok,
        validationError: validation.errorMessage,
        unknownFieldMessages: validation.unknownFieldMessages,
        stats,
      };
    });

    const validate = Effect.fn("BackupMerger.validate")(function* (
      inputPath: string,
      recoveryKey: Redacted.Redacted<RecoveryKey>,
    ): Effect.fn.Return<
      {
        readonly snapshotDir: string;
        readonly ok: boolean;
        readonly errorMessage: string | null;
        readonly unknownFieldMessages: ReadonlyArray<string>;
      },
      SignalBackupError
    > {
      const source = yield* store.loadBackupSource(inputPath, recoveryKey, 0);
      const report = yield* validator.validateEncryptedFile(
        source.snapshot.mainFilePath,
        recoveryKey,
        source.backupId,
      );
      return {
        snapshotDir: source.snapshot.snapshotDir,
        ok: report.ok,
        errorMessage: report.errorMessage,
        unknownFieldMessages: report.unknownFieldMessages,
      };
    });

    const merge = Effect.fn("BackupMerger.merge")(function* (
      request: MergeCommandRequest,
    ): Effect.fn.Return<MergeSummary, SignalBackupError> {
      yield* Effect.logInfo(`Loading ${request.inputs.length} Signal backup source(s)...`);

      const sources = yield* Effect.forEach(
        request.inputs,
        (spec, index) => store.loadBackupSource(spec.path, spec.recoveryKey, index),
        { concurrency: 2 },
      );

      const currentMs = yield* Clock.currentTimeMillis;
      const nowMs = BigInt(currentMs);
      const mergeOptions: MergeOptions = {
        ...request.options,
        backupTimeMs: request.options?.backupTimeMs ?? nowMs,
      };

      yield* Effect.logInfo("Merging and deduplicating backup frames...");
      const merged = yield* mergeBackupSources(sources, mergeOptions);

      // Validate logical frame structure with libsignal OnlineBackupValidator before writing
      yield* Effect.logInfo("Running libsignal OnlineBackupValidator on merged frames...");
      yield* validator.validateFramesOnline(merged.info, merged.frames);

      if (request.dryRun === true) {
        return {
          inputCount: sources.length,
          primarySourceIndex: merged.primarySource.index,
          outputSnapshotDir: "(dry-run)",
          outputBaseDir: request.outputBaseDir,
          totalInputChatItems: merged.totalInputChatItems,
          mergedChatItems: merged.mergedChatItems,
          deduplicatedChatItems: merged.deduplicatedChatItems,
          totalInputRecipients: merged.totalInputRecipients,
          mergedRecipients: merged.mergedRecipients,
          totalInputChats: merged.totalInputChats,
          mergedChats: merged.mergedChats,
          mediaFilesCopied: 0,
          mediaFilesMissing: merged.outputStats.missingMediaFiles,
          mediaPointersEnriched: merged.mediaPointersEnriched,
          validationUnknownFields: [],
          outputStats: merged.outputStats,
        };
      }

      const outputKey = request.outputRecoveryKey ?? merged.primarySource.recoveryKey;
      const outputBackupId = merged.primarySource.backupId;

      yield* Effect.logInfo("Writing encrypted merged backup and copying deduplicated media...");
      const written = yield* store.writeLocalBackup({
        outputBaseDir: request.outputBaseDir,
        ...(request.snapshotName !== undefined ? { snapshotName: request.snapshotName } : {}),
        recoveryKey: outputKey,
        backupId: outputBackupId,
        info: merged.info,
        frames: merged.frames,
        mediaSourceByName: merged.mediaSourceByName,
        referencedMediaNames: merged.referencedMediaNames,
        validateOutput: true,
      });

      return {
        inputCount: sources.length,
        primarySourceIndex: merged.primarySource.index,
        outputSnapshotDir: written.snapshotDir,
        outputBaseDir: written.outputBaseDir,
        totalInputChatItems: merged.totalInputChatItems,
        mergedChatItems: merged.mergedChatItems,
        deduplicatedChatItems: merged.deduplicatedChatItems,
        totalInputRecipients: merged.totalInputRecipients,
        mergedRecipients: merged.mergedRecipients,
        totalInputChats: merged.totalInputChats,
        mergedChats: merged.mergedChats,
        mediaFilesCopied: written.mediaFilesCopied,
        mediaFilesMissing: written.mediaFilesMissing,
        mediaPointersEnriched: merged.mediaPointersEnriched,
        validationUnknownFields: written.validationUnknownFields,
        outputStats: merged.outputStats,
      };
    });

    return BackupMerger.of({
      inspect,
      validate,
      merge,
    });
  }),
);
