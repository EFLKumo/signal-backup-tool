import {
  Console,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Redacted,
  References,
  Schema,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";

import type { InspectionReport, MergeSummary } from "../domain/BackupTypes.js";
import { parseRecoveryKey, type RecoveryKey } from "../domain/RecoveryKey.js";
import { BackupIoError, BackupValidationError, InvalidRecoveryKeyError } from "../errors.js";
import { BackupMerger, type MergeInputSpec } from "../services/BackupMerger.js";

const keyFlag = Flag.Redacted("key").pipe(
  Flag.withAlias("k"),
  Flag.withDescription(
    "Signal 64-character recovery key (supports Signal display format with spaces, '#' and '=')",
  ),
  Flag.atLeast(0),
);

const keyFileFlag = Flag.File("key-file", { mustExist: true }).pipe(
  Flag.withAlias("f"),
  Flag.withDescription("Path to a text file containing the Signal recovery key"),
  Flag.atLeast(0),
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print machine-readable JSON output"),
  Flag.withDefault(false),
);

const resolveSingleKey = Effect.fn("cli.resolveSingleKey")(function* (
  keys: ReadonlyArray<Redacted.Redacted<string>>,
  keyFiles: ReadonlyArray<string>,
): Effect.fn.Return<
  Redacted.Redacted<RecoveryKey>,
  InvalidRecoveryKeyError | BackupIoError,
  FileSystem.FileSystem
> {
  const fs = yield* FileSystem.FileSystem;
  const firstKey = keys[0];
  if (firstKey !== undefined) {
    return yield* firstKey.pipe(Redacted.value, parseRecoveryKey);
  }
  const firstFile = keyFiles[0];
  if (firstFile !== undefined) {
    const raw = yield* fs.readFileString(firstFile).pipe(
      Effect.mapError((cause) =>
        BackupIoError.make({
          path: firstFile,
          message: `Failed to read recovery key file: ${cause.message}`,
          cause,
        }),
      ),
    );
    return yield* parseRecoveryKey(raw);
  }
  return yield* InvalidRecoveryKeyError.make({
    message: "A recovery key is required. Pass --key <key> or --key-file <path>.",
  });
});

const resolveInputKeys = Effect.fn("cli.resolveInputKeys")(function* (
  inputPaths: ReadonlyArray<string>,
  keys: ReadonlyArray<Redacted.Redacted<string>>,
  keyFiles: ReadonlyArray<string>,
): Effect.fn.Return<
  ReadonlyArray<MergeInputSpec>,
  InvalidRecoveryKeyError | BackupIoError,
  FileSystem.FileSystem
> {
  const fs = yield* FileSystem.FileSystem;

  const rawKeys: Array<string> = [];
  for (const k of keys) {
    rawKeys.push(Redacted.value(k));
  }
  for (const filePath of keyFiles) {
    const text = yield* fs.readFileString(filePath).pipe(
      Effect.mapError((cause) =>
        BackupIoError.make({
          path: filePath,
          message: `Failed to read recovery key file: ${cause.message}`,
          cause,
        }),
      ),
    );
    rawKeys.push(text);
  }

  if (rawKeys.length === 0) {
    return yield* InvalidRecoveryKeyError.make({
      message: "At least one recovery key is required. Pass --key <key> or --key-file <path>.",
    });
  }

  if (rawKeys.length !== 1 && rawKeys.length !== inputPaths.length) {
    return yield* InvalidRecoveryKeyError.make({
      message: `Expected either 1 shared recovery key or ${inputPaths.length} recovery keys (one per input backup), got ${rawKeys.length}`,
    });
  }

  const parsedKeys = yield* Effect.forEach(rawKeys, (raw) => parseRecoveryKey(raw), {
    concurrency: 1,
  });

  const specs: Array<MergeInputSpec> = [];
  for (let i = 0; i < inputPaths.length; i++) {
    const inputPath = inputPaths[i];
    const key = parsedKeys.length === 1 ? parsedKeys[0] : parsedKeys[i];
    if (inputPath !== undefined && key !== undefined) {
      specs.push({ path: inputPath, recoveryKey: key });
    }
  }
  return specs;
});

const encodeJsonUnknown = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const formatInspectionJson = (report: InspectionReport) =>
  encodeJsonUnknown({
    ...report,
    version: `${report.version}`,
    backupTimeMs: `${report.backupTimeMs}`,
    backupTimeIso: DateTime.formatIso(DateTime.makeUnsafe(Number(report.backupTimeMs))),
  });

const formatMergeSummaryJson = (summary: MergeSummary) => encodeJsonUnknown(summary);

const withVerboseLogging = <A, E, R>(
  verbose: boolean,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, References.MinimumLogLevel, verbose ? "Info" : "Warn");

export const rootCommand = Command.make("signal-backup-merger").pipe(
  Command.withSharedFlags({
    verbose: Flag.Boolean("verbose").pipe(
      Flag.withDescription("Enable verbose diagnostic logging"),
      Flag.withDefault(false),
    ),
  }),
  Command.withDescription("Merge, deduplicate, inspect, and validate Signal local backups"),
);

const mergeCommand = Command.make(
  "merge",
  {
    backups: Argument.Directory("backups", { mustExist: true }).pipe(
      Argument.withDescription(
        "Signal local backup directories (SignalBackups root or signal-backup-* snapshot folders)",
      ),
      Argument.atLeast(1),
    ),
    output: Flag.Directory("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription(
        "Output Signal local backup root directory (will contain files/ and signal-backup-*)",
      ),
    ),
    keys: keyFlag,
    keyFiles: keyFileFlag,
    primary: Flag.Int("primary").pipe(
      Flag.withDescription(
        "0-based index of the primary backup (defaults to the backup with the newest timestamp)",
      ),
      Flag.optional,
    ),
    snapshotName: Flag.String("snapshot-name").pipe(
      Flag.withDescription(
        "Custom output snapshot folder name (defaults to signal-backup-YYYY-MM-DD-HH-MM-SS)",
      ),
      Flag.optional,
    ),
    deletedConflict: Flag.Literals("deleted-conflict", ["newest-wins", "preserve-content"]).pipe(
      Flag.withDescription(
        "Conflict policy when a message is deleted in one backup but present in another",
      ),
      Flag.withDefault("newest-wins"),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Run merge, deduplication, and libsignal OnlineBackupValidator without writing output",
      ),
      Flag.withDefault(false),
    ),
    json: jsonFlag,
  },
  Effect.fn("cli.merge")(function* ({
    backups,
    deletedConflict,
    dryRun,
    json,
    keyFiles,
    keys,
    output,
    primary,
    snapshotName,
  }) {
    const root = yield* rootCommand;
    const merger = yield* BackupMerger;

    const specs = yield* resolveInputKeys(backups, keys, keyFiles);

    const summary = yield* withVerboseLogging(
      root.verbose,
      merger.merge({
        inputs: specs,
        outputBaseDir: output,
        ...(Option.isSome(snapshotName) ? { snapshotName: snapshotName.value } : {}),
        options: {
          ...(Option.isSome(primary) ? { primaryIndex: primary.value } : {}),
          deletedConflictPolicy: deletedConflict,
        },
        dryRun,
      }),
    );

    if (json) {
      const outputJson = yield* formatMergeSummaryJson(summary);
      yield* Console.log(outputJson);
      return;
    }

    yield* Console.log(
      dryRun
        ? "Dry-run merge succeeded (libsignal OnlineBackupValidator PASSED)"
        : "Merge succeeded and passed libsignal validation!",
    );
    yield* Console.log(
      `  Inputs:              ${summary.inputCount} (primary index: ${summary.primarySourceIndex})`,
    );
    yield* Console.log(`  Output base dir:     ${summary.outputBaseDir}`);
    yield* Console.log(`  Output snapshot dir: ${summary.outputSnapshotDir}`);
    yield* Console.log(
      `  Recipients:          ${summary.mergedRecipients} (from ${summary.totalInputRecipients} input records)`,
    );
    yield* Console.log(
      `  Chats:               ${summary.mergedChats} (from ${summary.totalInputChats} input records)`,
    );
    yield* Console.log(
      `  Messages (ChatItems): ${summary.mergedChatItems} (from ${summary.totalInputChatItems}, deduplicated ${summary.deduplicatedChatItems})`,
    );
    yield* Console.log(
      `  Attachments:         ${summary.outputStats.referencedMediaFiles} referenced, ${summary.mediaFilesCopied} copied, ${summary.mediaFilesMissing} missing, ${summary.mediaPointersEnriched} pointers enriched`,
    );
    if (summary.validationUnknownFields.length > 0) {
      yield* Console.log(
        `  Validator warnings:  ${summary.validationUnknownFields.length} unknown field(s)`,
      );
    }
  }),
).pipe(
  Command.withDescription("Merge multiple Signal local backups into a single importable backup"),
  Command.withExamples([
    {
      command:
        "signal-backup-merger merge ./BackupA ./BackupB -o ./MergedSignalBackups -f ./recovery_key.txt",
      description: "Merge two Signal backups sharing the same recovery key",
    },
    {
      command:
        "signal-backup-merger merge ./BackupA ./BackupB -o ./Merged -f ./keyA.txt -f ./keyB.txt --primary 1",
      description: "Merge two backups with distinct recovery keys, using BackupB as primary",
    },
  ]),
);

const inspectCommand = Command.make(
  "inspect",
  {
    backup: Argument.Directory("backup", { mustExist: true }).pipe(
      Argument.withDescription("Signal local backup directory or snapshot directory"),
    ),
    keys: keyFlag,
    keyFiles: keyFileFlag,
    json: jsonFlag,
  },
  Effect.fn("cli.inspect")(function* ({ backup, json, keyFiles, keys }) {
    const root = yield* rootCommand;
    const merger = yield* BackupMerger;
    const key = yield* resolveSingleKey(keys, keyFiles);
    const report = yield* withVerboseLogging(root.verbose, merger.inspect(backup, key));

    if (json) {
      const outputJson = yield* formatInspectionJson(report);
      yield* Console.log(outputJson);
      return;
    }

    const isoTime = DateTime.formatIso(DateTime.makeUnsafe(Number(report.backupTimeMs)));
    yield* Console.log(`Signal Local Backup Inspection`);
    yield* Console.log(`  Snapshot:            ${report.snapshotDir}`);
    yield* Console.log(`  Main archive size:   ${report.mainBytes} bytes`);
    yield* Console.log(`  Proto version:       ${report.version}`);
    yield* Console.log(`  Backup time:         ${isoTime} (${report.backupTimeMs})`);
    yield* Console.log(
      `  App version:         ${report.currentAppVersion} (first: ${report.firstAppVersion || "unknown"})`,
    );
    yield* Console.log(`  Backup ID:           ${report.backupIdHex}`);
    yield* Console.log(
      `  libsignal valid:     ${report.validationOk ? "YES" : `NO (${report.validationError ?? "unknown error"})`}`,
    );
    yield* Console.log(`  Total frames:        ${report.stats.totalFrames}`);
    yield* Console.log(
      `  Recipients:          ${report.stats.recipients} (contacts: ${report.stats.contacts}, groups: ${report.stats.groups}, distLists: ${report.stats.distributionLists}, callLinks: ${report.stats.callLinks})`,
    );
    yield* Console.log(`  Chats:               ${report.stats.chats}`);
    yield* Console.log(`  ChatItems:           ${report.stats.chatItems}`);
    yield* Console.log(
      `  Stickers:            ${report.stats.installedStickerPacks} installed, ${report.stats.hiddenStickerPacks} hidden, ${report.stats.favoriteStickers} favorites`,
    );
    yield* Console.log(
      `  Folders / Profiles:  ${report.stats.chatFolders} folders, ${report.stats.notificationProfiles} notification profiles, ${report.stats.adHocCalls} ad-hoc calls`,
    );
    yield* Console.log(
      `  Media files:         ${report.stats.referencedMediaFiles} referenced, ${report.stats.availableMediaFiles} available, ${report.stats.missingMediaFiles} missing`,
    );
  }),
).pipe(
  Command.withDescription(
    "Inspect metadata, frame statistics, and validity of a Signal local backup",
  ),
);

const validateCommand = Command.make(
  "validate",
  {
    backup: Argument.Directory("backup", { mustExist: true }).pipe(
      Argument.withDescription("Signal local backup directory or snapshot directory"),
    ),
    keys: keyFlag,
    keyFiles: keyFileFlag,
    json: jsonFlag,
  },
  Effect.fn("cli.validate")(function* ({ backup, json, keyFiles, keys }) {
    const root = yield* rootCommand;
    const merger = yield* BackupMerger;
    const key = yield* resolveSingleKey(keys, keyFiles);
    const report = yield* withVerboseLogging(root.verbose, merger.validate(backup, key));

    if (json) {
      const outputJson = yield* encodeJsonUnknown(report);
      yield* Console.log(outputJson);
    } else if (report.ok) {
      yield* Console.log(`VALID: ${report.snapshotDir}`);
      if (report.unknownFieldMessages.length > 0) {
        yield* Console.log(`  Unknown fields (${report.unknownFieldMessages.length}):`);
        for (const msg of report.unknownFieldMessages) {
          yield* Console.log(`    - ${msg}`);
        }
      }
    }

    if (!report.ok) {
      return yield* BackupValidationError.make({
        message: report.errorMessage ?? "Backup validation failed",
        unknownFieldMessages: [...report.unknownFieldMessages],
      });
    }
  }),
).pipe(Command.withDescription("Validate a Signal local backup using official libsignal rules"));

export const cliCommand = rootCommand.pipe(
  Command.withSubcommands([mergeCommand, inspectCommand, validateCommand]),
);
