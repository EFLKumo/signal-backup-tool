import {
  Array as EffectArray,
  Clock,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Order,
  Path,
  pipe,
  String as EffectString,
} from "effect";
import type { Redacted } from "effect";

import type { BackupSource, ResolvedBackupSnapshot } from "../domain/BackupTypes.js";
import { bytesEqual, toHex } from "../domain/Bytes.js";
import type { RecoveryKey } from "../domain/RecoveryKey.js";
import {
  BackupCryptoError,
  BackupFramingError,
  BackupIoError,
  BackupStructureError,
  BackupValidationError,
} from "../errors.js";
import type { BackupInfo, Frame } from "../proto/gen/Backups_pb.js";
import { BackupCrypto } from "./BackupCrypto.js";
import { BackupValidator } from "./BackupValidator.js";
import { decodeFilesManifest, encodeFilesManifest } from "./Framing.js";

const SNAPSHOT_DIR_PATTERN = /^signal-backup-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/;
const SNAPSHOT_DIR_PREFIX = "signal-backup-";

export const formatTimestampForSnapshotDir = (epochMs: number): string => {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(epochMs));
  const pad2 = (n: number) => EffectString.padStart(`${n}`, 2, "0");
  return EffectArray.join(
    [
      EffectString.padStart(`${parts.year}`, 4, "0"),
      pad2(parts.month),
      pad2(parts.day),
      pad2(parts.hour),
      pad2(parts.minute),
      pad2(parts.second),
    ],
    "-",
  );
};

export interface WriteLocalBackupInput {
  readonly outputBaseDir: string;
  readonly snapshotName?: string;
  readonly recoveryKey: Redacted.Redacted<RecoveryKey>;
  readonly backupId: Uint8Array<ArrayBuffer>;
  readonly info: BackupInfo;
  readonly frames: ReadonlyArray<Frame>;
  readonly mediaSourceByName: ReadonlyMap<string, string>;
  readonly referencedMediaNames: ReadonlySet<string>;
  readonly validateOutput?: boolean;
}

export interface WriteLocalBackupResult {
  readonly outputBaseDir: string;
  readonly snapshotDir: string;
  readonly mainBytes: number;
  readonly mediaFilesCopied: number;
  readonly mediaFilesReused: number;
  readonly mediaFilesMissing: number;
  readonly validationUnknownFields: ReadonlyArray<string>;
}

export interface LocalBackupStoreService {
  readonly resolveSnapshot: (
    inputPath: string,
  ) => Effect.Effect<ResolvedBackupSnapshot, BackupIoError | BackupStructureError>;

  readonly readFilesManifest: (
    manifestPath: string,
  ) => Effect.Effect<ReadonlyArray<string>, BackupIoError | BackupFramingError>;

  readonly indexAvailableMediaFiles: (
    mediaFilesDir: string,
  ) => Effect.Effect<ReadonlyMap<string, string>, BackupIoError>;

  readonly loadBackupSource: (
    inputPath: string,
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    index: number,
  ) => Effect.Effect<
    BackupSource,
    BackupIoError | BackupStructureError | BackupCryptoError | BackupFramingError
  >;

  readonly writeLocalBackup: (
    input: WriteLocalBackupInput,
  ) => Effect.Effect<
    WriteLocalBackupResult,
    BackupIoError | BackupCryptoError | BackupFramingError | BackupValidationError
  >;
}

export class LocalBackupStore extends Context.Service<LocalBackupStore, LocalBackupStoreService>()(
  "signal-backup-merger/services/LocalBackupStore",
) {}

export const LocalBackupStoreLive: Layer.Layer<
  LocalBackupStore,
  never,
  FileSystem.FileSystem | Path.Path | BackupCrypto | BackupValidator
> = Layer.effect(
  LocalBackupStore,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* BackupCrypto;
    const validator = yield* BackupValidator;

    const isSnapshotDirectory = Effect.fnUntraced(function* (dir: string) {
      const hasMain = yield* fs
        .exists(path.join(dir, "main"))
        .pipe(Effect.orElseSucceed(() => false));
      const hasMetadata = yield* fs
        .exists(path.join(dir, "metadata"))
        .pipe(Effect.orElseSucceed(() => false));
      return hasMain && hasMetadata;
    });

    const resolveSnapshot = Effect.fn("LocalBackupStore.resolveSnapshot")(function* (
      inputPath: string,
    ): Effect.fn.Return<ResolvedBackupSnapshot, BackupIoError | BackupStructureError> {
      const absInput = path.resolve(inputPath);
      const exists = yield* fs.exists(absInput).pipe(
        Effect.mapError((cause) =>
          BackupIoError.make({
            path: absInput,
            message: `Failed to access input path: ${cause.message}`,
            cause,
          }),
        ),
      );

      if (!exists) {
        return yield* BackupStructureError.make({
          path: absInput,
          message: `Input path does not exist: ${absInput}`,
        });
      }

      const info = yield* fs.stat(absInput).pipe(
        Effect.mapError((cause) =>
          BackupIoError.make({
            path: absInput,
            message: `Failed to stat input path: ${cause.message}`,
            cause,
          }),
        ),
      );

      if (info.type !== "Directory") {
        return yield* BackupStructureError.make({
          path: absInput,
          message: `Expected a Signal local backup directory (either a SignalBackups folder or a signal-backup-* snapshot folder), got file: ${absInput}`,
        });
      }

      let snapshotDir: string;
      let backupsBaseDir: string;

      if (yield* isSnapshotDirectory(absInput)) {
        snapshotDir = absInput;
        backupsBaseDir = path.dirname(absInput);
      } else {
        const entries = yield* fs.readDirectory(absInput).pipe(
          Effect.mapError((cause) =>
            BackupIoError.make({
              path: absInput,
              message: `Failed to read backup root directory: ${cause.message}`,
              cause,
            }),
          ),
        );

        const matching = pipe(
          entries,
          EffectArray.filter((entry) => SNAPSHOT_DIR_PATTERN.test(entry)),
          EffectArray.sort(Order.flip(Order.String)),
        );

        const latest = matching[0];
        if (latest === undefined) {
          return yield* BackupStructureError.make({
            path: absInput,
            message: `Directory does not contain a Signal backup snapshot (missing 'main'/'metadata' or 'signal-backup-YYYY-MM-DD-HH-MM-SS' subdirectory): ${absInput}`,
          });
        }

        const candidateDir = path.join(absInput, latest);
        if (!(yield* isSnapshotDirectory(candidateDir))) {
          return yield* BackupStructureError.make({
            path: candidateDir,
            message: `Snapshot directory is missing required 'main' or 'metadata' files: ${candidateDir}`,
          });
        }

        snapshotDir = candidateDir;
        backupsBaseDir = absInput;
      }

      return {
        inputPath: absInput,
        snapshotDir,
        backupsBaseDir,
        mainFilePath: path.join(snapshotDir, "main"),
        metadataFilePath: path.join(snapshotDir, "metadata"),
        filesManifestPath: path.join(snapshotDir, "files"),
        mediaFilesDir: path.join(backupsBaseDir, "files"),
      };
    });

    const readFilesManifest = Effect.fn("LocalBackupStore.readFilesManifest")(function* (
      manifestPath: string,
    ): Effect.fn.Return<ReadonlyArray<string>, BackupIoError | BackupFramingError> {
      const exists = yield* fs.exists(manifestPath).pipe(
        Effect.mapError((cause) =>
          BackupIoError.make({
            path: manifestPath,
            message: `Failed to check files manifest: ${cause.message}`,
            cause,
          }),
        ),
      );
      if (!exists) {
        return [];
      }

      const raw = yield* fs.readFile(manifestPath).pipe(
        Effect.mapError((cause) =>
          BackupIoError.make({
            path: manifestPath,
            message: `Failed to read files manifest: ${cause.message}`,
            cause,
          }),
        ),
      );

      return yield* Effect.try({
        try: () => decodeFilesManifest(raw),
        catch: (cause) =>
          BackupFramingError.make({
            message: `Failed to parse files manifest ${manifestPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      });
    });

    const indexAvailableMediaFiles = Effect.fn("LocalBackupStore.indexAvailableMediaFiles")(
      function* (
        mediaFilesDir: string,
      ): Effect.fn.Return<ReadonlyMap<string, string>, BackupIoError> {
        const result = new Map<string, string>();

        const dirExists = yield* fs.exists(mediaFilesDir).pipe(
          Effect.mapError((cause) =>
            BackupIoError.make({
              path: mediaFilesDir,
              message: `Failed to check media files directory: ${cause.message}`,
              cause,
            }),
          ),
        );
        if (!dirExists) {
          return result;
        }

        const buckets = yield* fs.readDirectory(mediaFilesDir).pipe(
          Effect.mapError((cause) =>
            BackupIoError.make({
              path: mediaFilesDir,
              message: `Failed to list media files directory: ${cause.message}`,
              cause,
            }),
          ),
        );

        for (const bucket of buckets) {
          const bucketPath = path.join(mediaFilesDir, bucket);
          const bucketInfo = yield* fs.stat(bucketPath).pipe(
            Effect.mapError((cause) =>
              BackupIoError.make({
                path: bucketPath,
                message: `Failed to stat media bucket: ${cause.message}`,
                cause,
              }),
            ),
          );
          if (bucketInfo.type !== "Directory") {
            continue;
          }

          const files = yield* fs.readDirectory(bucketPath).pipe(
            Effect.mapError((cause) =>
              BackupIoError.make({
                path: bucketPath,
                message: `Failed to list media bucket: ${cause.message}`,
                cause,
              }),
            ),
          );

          for (const fileName of files) {
            if (EffectString.includes(fileName, ".tmp-")) {
              continue;
            }
            result.set(fileName, path.join(bucketPath, fileName));
          }
        }

        return result;
      },
    );

    const loadBackupSource = Effect.fn("LocalBackupStore.loadBackupSource")(function* (
      inputPath: string,
      recoveryKey: Redacted.Redacted<RecoveryKey>,
      index: number,
    ): Effect.fn.Return<
      BackupSource,
      BackupIoError | BackupStructureError | BackupCryptoError | BackupFramingError
    > {
      const snapshot = yield* resolveSnapshot(inputPath);
      const metadataBytes = yield* fs.readFile(snapshot.metadataFilePath).pipe(
        Effect.mapError((cause) =>
          BackupIoError.make({
            path: snapshot.metadataFilePath,
            message: `Failed to read backup metadata: ${cause.message}`,
            cause,
          }),
        ),
      );

      const { backupId } = yield* crypto.decryptMetadata(recoveryKey, metadataBytes);
      const decoded = yield* crypto.decryptMainBackupFile(
        snapshot.mainFilePath,
        recoveryKey,
        backupId,
      );
      const manifestNames = yield* readFilesManifest(snapshot.filesManifestPath);
      const availableMediaFiles = yield* indexAvailableMediaFiles(snapshot.mediaFilesDir);

      return {
        index,
        snapshot,
        recoveryKey,
        backupId,
        mainBytes: decoded.fileBytes,
        info: decoded.info,
        frames: decoded.frames,
        manifestMediaNames: new Set(manifestNames),
        availableMediaFiles,
      };
    });

    const writeLocalBackup = Effect.fn("LocalBackupStore.writeLocalBackup")(function* (
      input: WriteLocalBackupInput,
    ): Effect.fn.Return<
      WriteLocalBackupResult,
      BackupIoError | BackupCryptoError | BackupFramingError | BackupValidationError
    > {
      const outputBaseDir = path.resolve(input.outputBaseDir);
      const nowMs = yield* Clock.currentTimeMillis;
      const snapshotName =
        input.snapshotName ?? `${SNAPSHOT_DIR_PREFIX}${formatTimestampForSnapshotDir(nowMs)}`;
      const finalSnapshotDir = path.join(outputBaseDir, snapshotName);
      const stagingSnapshotDir = path.join(outputBaseDir, `.${snapshotName}.staging-${nowMs}`);
      const outputFilesDir = path.join(outputBaseDir, "files");

      yield* fs.makeDirectory(outputBaseDir, { recursive: true }).pipe(
        Effect.mapError((cause) =>
          BackupIoError.make({
            path: outputBaseDir,
            message: `Failed to create output base directory: ${cause.message}`,
            cause,
          }),
        ),
      );

      yield* fs.makeDirectory(outputFilesDir, { recursive: true }).pipe(
        Effect.mapError((cause) =>
          BackupIoError.make({
            path: outputFilesDir,
            message: `Failed to create output files directory: ${cause.message}`,
            cause,
          }),
        ),
      );

      const finalExists = yield* fs.exists(finalSnapshotDir).pipe(
        Effect.mapError((cause) =>
          BackupIoError.make({
            path: finalSnapshotDir,
            message: `Failed to check destination snapshot directory: ${cause.message}`,
            cause,
          }),
        ),
      );
      if (finalExists) {
        return yield* BackupIoError.make({
          path: finalSnapshotDir,
          message: `Destination snapshot directory already exists: ${finalSnapshotDir}`,
        });
      }

      yield* fs.makeDirectory(stagingSnapshotDir, { recursive: true }).pipe(
        Effect.mapError((cause) =>
          BackupIoError.make({
            path: stagingSnapshotDir,
            message: `Failed to create staging snapshot directory: ${cause.message}`,
            cause,
          }),
        ),
      );

      const writeBody = Effect.gen(function* () {
        const stagingMainPath = path.join(stagingSnapshotDir, "main");
        const stagingMetadataPath = path.join(stagingSnapshotDir, "metadata");
        const stagingFilesPath = path.join(stagingSnapshotDir, "files");

        // 1. Encrypt and write main backup stream
        const mainBytes = yield* crypto.encryptMainBackupFile(
          stagingMainPath,
          input.recoveryKey,
          input.backupId,
          input.info,
          input.frames,
        );

        // 2. Write and round-trip verify metadata
        const metadataBytes = yield* crypto.encryptMetadata(input.recoveryKey, input.backupId);
        yield* fs.writeFile(stagingMetadataPath, metadataBytes).pipe(
          Effect.mapError((cause) =>
            BackupIoError.make({
              path: stagingMetadataPath,
              message: `Failed to write metadata file: ${cause.message}`,
              cause,
            }),
          ),
        );
        const verifiedMeta = yield* crypto.decryptMetadata(input.recoveryKey, metadataBytes);
        if (!bytesEqual(verifiedMeta.backupId, input.backupId)) {
          return yield* BackupCryptoError.make({
            operation: "verifyMetadataRoundTrip",
            message: `Metadata round-trip backupId mismatch (expected ${toHex(input.backupId)})`,
          });
        }

        // 3. Copy deduplicated referenced media files into output/files/<prefix>/<mediaName>
        const sortedMediaNames = EffectArray.sort(
          Array.from(input.referencedMediaNames),
          Order.String,
        );

        let mediaFilesCopied = 0;
        let mediaFilesReused = 0;
        let mediaFilesMissing = 0;
        const manifestMediaNames: Array<string> = [];

        const createdBuckets = new Set<string>();

        for (const mediaName of sortedMediaNames) {
          if (mediaName.length < 2) {
            continue;
          }
          const sourcePath = input.mediaSourceByName.get(mediaName);
          if (sourcePath === undefined) {
            mediaFilesMissing += 1;
            continue;
          }

          manifestMediaNames.push(mediaName);

          const prefix = EffectString.slice(0, 2)(mediaName);
          const bucketDir = path.join(outputFilesDir, prefix);
          if (!createdBuckets.has(prefix)) {
            yield* fs.makeDirectory(bucketDir, { recursive: true }).pipe(
              Effect.mapError((cause) =>
                BackupIoError.make({
                  path: bucketDir,
                  message: `Failed to create media bucket directory: ${cause.message}`,
                  cause,
                }),
              ),
            );
            createdBuckets.add(prefix);
          }

          const destPath = path.join(bucketDir, mediaName);
          const destExists = yield* fs.exists(destPath).pipe(
            Effect.mapError((cause) =>
              BackupIoError.make({
                path: destPath,
                message: `Failed to check destination media file: ${cause.message}`,
                cause,
              }),
            ),
          );

          if (destExists) {
            const [srcStat, dstStat] = yield* Effect.all([fs.stat(sourcePath), fs.stat(destPath)], {
              concurrency: "unbounded",
            }).pipe(
              Effect.mapError((cause) =>
                BackupIoError.make({
                  path: destPath,
                  message: `Failed to stat media file: ${cause.message}`,
                  cause,
                }),
              ),
            );
            if (srcStat.size === dstStat.size) {
              mediaFilesReused += 1;
              continue;
            }
          }

          const tempDestPath = `${destPath}.tmp-${nowMs}`;
          yield* fs.copyFile(sourcePath, tempDestPath).pipe(
            Effect.andThen(fs.rename(tempDestPath, destPath)),
            Effect.onError(() => fs.remove(tempDestPath, { force: true }).pipe(Effect.ignore)),
            Effect.mapError((cause) =>
              BackupIoError.make({
                path: destPath,
                message: `Failed to copy media file ${mediaName}: ${cause.message}`,
                cause,
              }),
            ),
          );
          mediaFilesCopied += 1;
        }

        // 4. Write files manifest
        const manifestBytes = encodeFilesManifest(manifestMediaNames);
        yield* fs.writeFile(stagingFilesPath, manifestBytes).pipe(
          Effect.mapError((cause) =>
            BackupIoError.make({
              path: stagingFilesPath,
              message: `Failed to write files manifest: ${cause.message}`,
              cause,
            }),
          ),
        );

        // 5. Run full libsignal encrypted backup validation before committing snapshot dir
        let validationUnknownFields: ReadonlyArray<string> = [];
        if (input.validateOutput !== false) {
          const report = yield* validator.validateEncryptedFile(
            stagingMainPath,
            input.recoveryKey,
            input.backupId,
          );
          if (!report.ok) {
            return yield* BackupValidationError.make({
              message: report.errorMessage ?? "libsignal backup validation failed",
              unknownFieldMessages: [...report.unknownFieldMessages],
            });
          }
          validationUnknownFields = report.unknownFieldMessages;
        }

        // 6. Atomically promote staging snapshot directory to final location
        yield* fs.rename(stagingSnapshotDir, finalSnapshotDir).pipe(
          Effect.mapError((cause) =>
            BackupIoError.make({
              path: finalSnapshotDir,
              message: `Failed to move staging snapshot into place: ${cause.message}`,
              cause,
            }),
          ),
        );

        return {
          outputBaseDir,
          snapshotDir: finalSnapshotDir,
          mainBytes,
          mediaFilesCopied,
          mediaFilesReused,
          mediaFilesMissing,
          validationUnknownFields,
        };
      });

      return yield* writeBody.pipe(
        Effect.onError(() =>
          fs.remove(stagingSnapshotDir, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
      );
    });

    return LocalBackupStore.of({
      resolveSnapshot,
      readFilesManifest,
      indexAvailableMediaFiles,
      loadBackupSource,
      writeLocalBackup,
    });
  }),
);
