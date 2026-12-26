import { create } from "@bufbuild/protobuf";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Array as EffectArray, Effect, FileSystem, Layer, Path } from "effect";

import { collectReferencedLocalMediaNames } from "../src/domain/FilePointers.js";
import { parseRecoveryKey } from "../src/domain/RecoveryKey.js";
import { BackupInfoSchema } from "../src/proto/gen/Backups_pb.js";
import { BackupCryptoLive } from "../src/services/BackupCrypto.js";
import { BackupMerger, BackupMergerLive } from "../src/services/BackupMerger.js";
import { BackupValidator, BackupValidatorLive } from "../src/services/BackupValidator.js";
import { LocalBackupStore, LocalBackupStoreLive } from "../src/services/LocalBackupStore.js";

const SAMPLE_BACKUP_DIR = "C:\\Users\\EFL\\Downloads\\SignalBackups";
const SAMPLE_KEY_FILE = "C:\\Users\\EFL\\Downloads\\SignalBackups\\recovery_key.txt";

const AppLayer = BackupMergerLive.pipe(
  Layer.provideMerge(LocalBackupStoreLive),
  Layer.provideMerge(BackupValidatorLive),
  Layer.provideMerge(BackupCryptoLive),
  Layer.provideMerge(NodeServices.layer),
);

describe("Real Signal backup split-and-merge round-trip", () => {
  layer(AppLayer)("with live backup services", (it) => {
    it.effect(
      "splits the real 46k-frame backup into two overlapping backups and merges them back with 0 data loss and passing libsignal validation",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const store = yield* LocalBackupStore;
          const merger = yield* BackupMerger;
          const validator = yield* BackupValidator;

          const [hasDir, hasKey] = yield* Effect.all(
            [fs.exists(SAMPLE_BACKUP_DIR), fs.exists(SAMPLE_KEY_FILE)],
            { concurrency: "unbounded" },
          );
          if (!hasDir || !hasKey) {
            return;
          }

          const rawKey = yield* fs.readFileString(SAMPLE_KEY_FILE);
          const key = yield* parseRecoveryKey(rawKey);
          const original = yield* store.loadBackupSource(SAMPLE_BACKUP_DIR, key, 0);

          const nonChatFrames = EffectArray.filter(
            original.frames,
            (f) => f.item.case !== "chatItem",
          );
          const chatFrames = EffectArray.filter(original.frames, (f) => f.item.case === "chatItem");
          assert.isAbove(chatFrames.length, 1000);

          // Split chat items into two overlapping slices: [0 .. 70%) and [40% .. 100%)
          const splitHigh = Math.floor(chatFrames.length * 0.7);
          const splitLow = Math.floor(chatFrames.length * 0.4);
          const framesPart1 = [...nonChatFrames, ...chatFrames.slice(0, splitHigh)];
          const framesPart2 = [...nonChatFrames, ...chatFrames.slice(splitLow)];

          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "signal-real-split-" });
          const dirPart1 = path.join(tmpRoot, "Part1");
          const dirPart2 = path.join(tmpRoot, "Part2");
          const dirMerged = path.join(tmpRoot, "Merged");

          const infoPart1 = create(BackupInfoSchema, {
            ...original.info,
            backupTimeMs: original.info.backupTimeMs - 10_000n,
          });
          const infoPart2 = create(BackupInfoSchema, {
            ...original.info,
            backupTimeMs: original.info.backupTimeMs,
          });

          yield* store.writeLocalBackup({
            outputBaseDir: dirPart1,
            snapshotName: "signal-backup-2026-12-26-05-20-00",
            recoveryKey: key,
            backupId: original.backupId,
            info: infoPart1,
            frames: framesPart1,
            mediaSourceByName: new Map(),
            referencedMediaNames: collectReferencedLocalMediaNames(framesPart1),
            validateOutput: true,
          });

          yield* store.writeLocalBackup({
            outputBaseDir: dirPart2,
            snapshotName: "signal-backup-2026-12-26-05-27-46",
            recoveryKey: key,
            backupId: original.backupId,
            info: infoPart2,
            frames: framesPart2,
            mediaSourceByName: new Map(),
            referencedMediaNames: collectReferencedLocalMediaNames(framesPart2),
            validateOutput: true,
          });

          const summary = yield* merger.merge({
            inputs: [
              { path: dirPart1, recoveryKey: key },
              { path: dirPart2, recoveryKey: key },
            ],
            outputBaseDir: dirMerged,
            snapshotName: "signal-backup-2026-12-26-06-00-00",
          });

          const expectedOverlap = splitHigh - splitLow;
          assert.strictEqual(summary.mergedChatItems, chatFrames.length);
          assert.strictEqual(summary.deduplicatedChatItems, expectedOverlap);

          const reloaded = yield* store.loadBackupSource(dirMerged, key, 0);
          const report = yield* validator.validateEncryptedFile(
            reloaded.snapshot.mainFilePath,
            key,
            reloaded.backupId,
          );
          assert.isTrue(report.ok, report.errorMessage ?? "real merged backup must pass libsignal");
        }).pipe(Effect.scoped),
      { timeout: 60_000 },
    );
  });
});
