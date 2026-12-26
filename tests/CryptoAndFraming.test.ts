import { create } from "@bufbuild/protobuf";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { AccountEntropyPool } from "@signalapp/libsignal-client/dist/AccountKeys.js";
import {
  Array as EffectArray,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Path,
  String as EffectString,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";

import { bytesEqual, sha256, toArrayBufferBytes, toHex } from "../src/domain/Bytes.js";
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
  FrameSchema,
  RecipientSchema,
  SelfSchema,
} from "../src/proto/gen/Backups_pb.js";
import { BackupCrypto, BackupCryptoLive } from "../src/services/BackupCrypto.js";
import { BackupValidator, BackupValidatorLive } from "../src/services/BackupValidator.js";
import {
  decodeFilesManifest,
  DelimitedFrameParser,
  encodeDelimited,
  encodeFilesManifest,
  encodeVarint32,
} from "../src/services/Framing.js";

const TestLayer = Layer.mergeAll(
  BackupValidatorLive,
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto,
).pipe(Layer.provideMerge(BackupCryptoLive), Layer.provideMerge(NodeServices.layer));

describe("Framing & BackupCrypto", () => {
  it("round-trips varint32 delimited frames across single-byte chunk boundaries", () => {
    const payloads = [
      new Uint8Array(0),
      new Uint8Array([1, 2, 3]),
      new Uint8Array(200).fill(0xab),
      new Uint8Array(20_000).fill(0xcd),
    ];

    const streamBytes = Buffer.concat(EffectArray.map(payloads, (p) => encodeDelimited(p)));
    const parser = new DelimitedFrameParser();
    const decoded: Array<Uint8Array> = [];

    // Feed 1 byte at a time to stress every boundary condition
    for (let i = 0; i < streamBytes.byteLength; i++) {
      parser.push(streamBytes.subarray(i, i + 1), (frame) => {
        decoded.push(new Uint8Array(frame));
      });
    }
    parser.finish();

    assert.strictEqual(decoded.length, payloads.length);
    for (let i = 0; i < payloads.length; i++) {
      assert.isTrue(bytesEqual(decoded[i], payloads[i]));
    }

    // Spot check varint lengths
    assert.strictEqual(encodeVarint32(0).byteLength, 1);
    assert.strictEqual(encodeVarint32(127).byteLength, 1);
    assert.strictEqual(encodeVarint32(128).byteLength, 2);
    assert.strictEqual(encodeVarint32(16_384).byteLength, 3);
  });

  it("round-trips local backup files manifest", () => {
    const names = [
      EffectString.repeat(64)("a"),
      EffectString.repeat(4)("0123456789abcdef"),
      EffectString.repeat(64)("f"),
    ];
    const encoded = encodeFilesManifest(names);
    const decoded = decodeFilesManifest(encoded);
    assert.deepStrictEqual(decoded, names);
  });

  layer(TestLayer)("with Effect crypto and storage services", (it) => {
    it.effect("pure sha256 matches Effect WebCrypto Digest.sha256 across input sizes", () =>
      Effect.gen(function* () {
        const digest = yield* Digest.Digest;
        const samples = [
          new Uint8Array(0),
          new TextEncoder().encode("abc"),
          new Uint8Array(96).map((_, i) => i),
          new Uint8Array(257).map((_, i) => (i * 31) & 0xff),
        ];
        for (const sample of samples) {
          const expected = yield* digest.digestHex(Digest.sha256, sample);
          assert.strictEqual(toHex(sha256(sample)), expected);
        }
      }),
    );

    it.effect(
      "round-trips metadata encryption and main backup encryption with libsignal validation",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* BackupCrypto;
          const validator = yield* BackupValidator;
          const random = yield* SecureRandom.SecureRandom;

          const key = yield* parseRecoveryKey(AccountEntropyPool.generate());
          const backupIdRaw = yield* random.randomBytes(16);
          const backupId = toArrayBufferBytes(backupIdRaw);
          const mediaRootRaw = yield* random.randomBytes(32);
          const profileKeyRaw = yield* random.randomBytes(32);

          // Metadata round-trip
          const metaBytes = yield* crypto.encryptMetadata(key, backupId);
          const decodedMeta = yield* crypto.decryptMetadata(key, metaBytes);
          assert.strictEqual(decodedMeta.version, 1);
          assert.isTrue(bytesEqual(decodedMeta.backupId, backupId));

          // Main backup round-trip + libsignal validation
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "signal-backup-crypto-" });
          const mainPath = path.join(tmpDir, "main");

          const info = create(BackupInfoSchema, {
            version: 1n,
            backupTimeMs: 1_750_000_000_000n,
            mediaRootBackupKey: toArrayBufferBytes(mediaRootRaw),
            currentAppVersion: "Desktop 8.39.3",
            firstAppVersion: "Desktop 8.39.3",
          });

          const frames = [
            create(FrameSchema, {
              item: {
                case: "account",
                value: create(AccountDataSchema, {
                  profileKey: toArrayBufferBytes(profileKeyRaw),
                  givenName: "Test",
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
          ];

          const writtenBytes = yield* crypto.encryptMainBackupFile(
            mainPath,
            key,
            backupId,
            info,
            frames,
          );
          assert.isAbove(writtenBytes, 64);

          // Official libsignal encrypted backup validation
          const report = yield* validator.validateEncryptedFile(mainPath, key, backupId);
          assert.isTrue(report.ok, report.errorMessage ?? "expected valid backup");

          // Decrypt and verify contents
          const decoded = yield* crypto.decryptMainBackupFile(mainPath, key, backupId);
          assert.strictEqual(decoded.info.backupTimeMs, info.backupTimeMs);
          assert.strictEqual(decoded.frames.length, 2);

          // Tamper with 1 byte and verify HMAC check fails
          const originalBytes = yield* fs.readFile(mainPath);
          const raw = new Uint8Array(originalBytes);
          raw[20] = (raw[20] ?? 0) ^ 0xff;
          const tamperedPath = path.join(tmpDir, "main-tampered");
          yield* fs.writeFile(tamperedPath, raw);

          const tamperedExit = yield* Effect.exit(
            crypto.decryptMainBackupFile(tamperedPath, key, backupId),
          );
          assert.isTrue(Exit.isFailure(tamperedExit));
        }).pipe(Effect.scoped),
    );
  });
});
