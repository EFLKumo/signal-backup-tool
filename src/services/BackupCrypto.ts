import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { AccountEntropyPool } from "@signalapp/libsignal-client/dist/AccountKeys.js";
import { MessageBackupKey } from "@signalapp/libsignal-client/dist/MessageBackup.js";
import { Context, Effect, FileSystem, Layer, Redacted } from "effect";
import { Cipher, Mac, SecureRandom } from "effect/crypto";

import { LOCAL_BACKUP_METADATA_VERSION } from "../domain/BackupTypes.js";
import { bytesEqual, concatBytes, toArrayBufferBytes } from "../domain/Bytes.js";
import type { RecoveryKey } from "../domain/RecoveryKey.js";
import { BackupCryptoError, BackupFramingError } from "../errors.js";
import type { BackupInfo, Frame } from "../proto/gen/Backups_pb.js";
import { BackupInfoSchema, FrameSchema } from "../proto/gen/Backups_pb.js";
import { Metadata_EncryptedBackupIdSchema, MetadataSchema } from "../proto/gen/LocalBackup_pb.js";
import { DelimitedFrameParser, encodePaddedGzip, gunzipBytes } from "./Framing.js";

const METADATA_IV_LENGTH = 12;
const MAIN_IV_LENGTH = 16;
const HMAC_LENGTH = 32;
const FORWARD_SECRECY_MAGIC = new Uint8Array([0x53, 0x42, 0x41, 0x43, 0x4b, 0x55, 0x50, 0x01]);

export interface DecodedMainBackup {
  readonly info: BackupInfo;
  readonly frames: ReadonlyArray<Frame>;
  readonly fileBytes: number;
}

export interface DecodedLocalMetadata {
  readonly version: number;
  readonly backupId: Uint8Array<ArrayBuffer>;
}

export interface BackupCryptoService {
  readonly decryptMetadata: (
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    metadataBytes: Uint8Array,
  ) => Effect.Effect<DecodedLocalMetadata, BackupCryptoError>;

  readonly encryptMetadata: (
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    backupId: Uint8Array<ArrayBuffer>,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, BackupCryptoError>;

  readonly deriveMessageBackupKey: (
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    backupId: Uint8Array<ArrayBuffer>,
  ) => Effect.Effect<MessageBackupKey, BackupCryptoError>;

  readonly decryptMainBackupFile: (
    filePath: string,
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    backupId: Uint8Array<ArrayBuffer>,
  ) => Effect.Effect<DecodedMainBackup, BackupCryptoError | BackupFramingError>;

  readonly encryptMainBackupFile: (
    filePath: string,
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    backupId: Uint8Array<ArrayBuffer>,
    info: BackupInfo,
    frames: ReadonlyArray<Frame>,
  ) => Effect.Effect<number, BackupCryptoError | BackupFramingError>;
}

export class BackupCrypto extends Context.Service<BackupCrypto, BackupCryptoService>()(
  "signal-backup-merger/services/BackupCrypto",
) {}

const makeCtrIv = (iv12: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(16));
  out.set(iv12, 0);
  return out;
};

const mapCryptoError =
  (operation: string) =>
  (cause: unknown): BackupCryptoError =>
    BackupCryptoError.make({
      operation,
      message: cause instanceof Error ? cause.message : String(cause),
      cause,
    });

const WebCryptoDepsLayer = Layer.mergeAll(Cipher.layerWebCrypto, Mac.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);

export const BackupCryptoLive: Layer.Layer<BackupCrypto, never, FileSystem.FileSystem> =
  Layer.effect(
    BackupCrypto,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cipher = yield* Cipher.Cipher;
      const mac = yield* Mac.Mac;
      const secureRandom = yield* SecureRandom.SecureRandom;

      const deriveMessageBackupKey = Effect.fn("BackupCrypto.deriveMessageBackupKey")(function* (
        recoveryKey: Redacted.Redacted<RecoveryKey>,
        backupId: Uint8Array<ArrayBuffer>,
      ): Effect.fn.Return<MessageBackupKey, BackupCryptoError> {
        return yield* Effect.try({
          try: () => {
            const backupKey = AccountEntropyPool.deriveBackupKey(Redacted.value(recoveryKey));
            return new MessageBackupKey({ backupKey, backupId });
          },
          catch: mapCryptoError("deriveMessageBackupKey"),
        });
      });

      const decryptMetadata = Effect.fn("BackupCrypto.decryptMetadata")(function* (
        recoveryKey: Redacted.Redacted<RecoveryKey>,
        metadataBytes: Uint8Array,
      ): Effect.fn.Return<DecodedLocalMetadata, BackupCryptoError> {
        const parsed = yield* Effect.try({
          try: () => {
            const metadata = fromBinary(MetadataSchema, metadataBytes);
            if (metadata.version !== LOCAL_BACKUP_METADATA_VERSION) {
              throw new Error(
                `Unsupported local backup metadata version: ${metadata.version} (expected ${LOCAL_BACKUP_METADATA_VERSION})`,
              );
            }
            const encrypted = metadata.backupId;
            if (encrypted === undefined) {
              throw new Error("Local backup metadata is missing encrypted backupId");
            }
            if (encrypted.iv.byteLength !== METADATA_IV_LENGTH) {
              throw new Error(
                `Invalid metadata backupId IV length: ${encrypted.iv.byteLength} (expected ${METADATA_IV_LENGTH})`,
              );
            }
            if (encrypted.encryptedId.byteLength === 0) {
              throw new Error("Local backup metadata has empty encryptedId");
            }
            const backupKey = AccountEntropyPool.deriveBackupKey(Redacted.value(recoveryKey));
            const metadataKeyBytes = backupKey.deriveLocalBackupMetadataKey();
            return {
              version: metadata.version,
              iv: encrypted.iv,
              encryptedId: encrypted.encryptedId,
              metadataKeyBytes,
            };
          },
          catch: mapCryptoError("decryptMetadata"),
        });

        const ctrKey = yield* Cipher.key(Cipher.aes256Ctr, parsed.metadataKeyBytes).pipe(
          Effect.mapError(mapCryptoError("decryptMetadata")),
        );
        const plain = yield* cipher
          .decrypt(ctrKey, parsed.encryptedId, { iv: makeCtrIv(parsed.iv) })
          .pipe(Effect.mapError(mapCryptoError("decryptMetadata")));

        return {
          version: parsed.version,
          backupId: toArrayBufferBytes(plain),
        };
      });

      const encryptMetadata = Effect.fn("BackupCrypto.encryptMetadata")(function* (
        recoveryKey: Redacted.Redacted<RecoveryKey>,
        backupId: Uint8Array<ArrayBuffer>,
      ): Effect.fn.Return<Uint8Array<ArrayBuffer>, BackupCryptoError> {
        const metadataKeyBytes = yield* Effect.try({
          try: () =>
            AccountEntropyPool.deriveBackupKey(
              Redacted.value(recoveryKey),
            ).deriveLocalBackupMetadataKey(),
          catch: mapCryptoError("encryptMetadata"),
        });

        const rawIv = yield* secureRandom.randomBytes(METADATA_IV_LENGTH);
        const iv = toArrayBufferBytes(rawIv);
        const ctrKey = yield* Cipher.key(Cipher.aes256Ctr, metadataKeyBytes).pipe(
          Effect.mapError(mapCryptoError("encryptMetadata")),
        );
        const encryptedRaw = yield* cipher
          .encrypt(ctrKey, backupId, { iv: makeCtrIv(iv) })
          .pipe(Effect.mapError(mapCryptoError("encryptMetadata")));
        const encryptedId = toArrayBufferBytes(encryptedRaw);

        const message = create(MetadataSchema, {
          version: LOCAL_BACKUP_METADATA_VERSION,
          backupId: create(Metadata_EncryptedBackupIdSchema, {
            iv,
            encryptedId,
          }),
        });
        return toArrayBufferBytes(toBinary(MetadataSchema, message));
      });

      const decryptMainBackupFile = Effect.fn("BackupCrypto.decryptMainBackupFile")(function* (
        filePath: string,
        recoveryKey: Redacted.Redacted<RecoveryKey>,
        backupId: Uint8Array<ArrayBuffer>,
      ): Effect.fn.Return<DecodedMainBackup, BackupCryptoError | BackupFramingError> {
        const messageKey = yield* deriveMessageBackupKey(recoveryKey, backupId);
        const fileBytes = yield* fs
          .readFile(filePath)
          .pipe(Effect.mapError(mapCryptoError("readMainBackup")));

        const fileSize = fileBytes.byteLength;
        if (fileSize < MAIN_IV_LENGTH + HMAC_LENGTH + 16) {
          return yield* BackupCryptoError.make({
            operation: "decryptMainBackupFile",
            message: `Backup file is too small (${fileSize} bytes) to contain IV, ciphertext, and HMAC`,
          });
        }

        if (
          bytesEqual(fileBytes.subarray(0, FORWARD_SECRECY_MAGIC.byteLength), FORWARD_SECRECY_MAGIC)
        ) {
          return yield* BackupCryptoError.make({
            operation: "verifyMac",
            message:
              "Backup file has a cloud forward-secrecy prefix (SBACKUP\\x01); local backups do not use forward secrecy tokens",
          });
        }

        const payloadEnd = fileSize - HMAC_LENGTH;
        const authenticatedPayload = fileBytes.subarray(0, payloadEnd);
        const theirMac = fileBytes.subarray(payloadEnd);

        const hmacKey = yield* Mac.key(Mac.hmacSha256, messageKey.hmacKey).pipe(
          Effect.mapError(mapCryptoError("verifyMac")),
        );
        const isValidMac = yield* mac
          .verify(hmacKey, theirMac, authenticatedPayload)
          .pipe(Effect.mapError(mapCryptoError("verifyMac")));

        if (!isValidMac) {
          return yield* BackupCryptoError.make({
            operation: "verifyMac",
            message:
              "HMAC verification failed — recovery key may be incorrect or backup file is corrupted",
          });
        }

        const iv = authenticatedPayload.subarray(0, MAIN_IV_LENGTH);
        const ciphertext = authenticatedPayload.subarray(MAIN_IV_LENGTH);

        const aesKey = yield* Cipher.key(Cipher.aes256Cbc, messageKey.aesKey).pipe(
          Effect.mapError(mapCryptoError("decryptMainBackupFile")),
        );
        const compressed = yield* cipher
          .decrypt(aesKey, ciphertext, { iv })
          .pipe(Effect.mapError(mapCryptoError("decryptMainBackupFile")));

        const uncompressed = yield* gunzipBytes(compressed);

        return yield* Effect.try({
          try: () => {
            const parser = new DelimitedFrameParser();
            let info: BackupInfo | undefined;
            const frames: Array<Frame> = [];

            parser.push(uncompressed, (frameBytes) => {
              if (info === undefined) {
                info = fromBinary(BackupInfoSchema, frameBytes);
              } else {
                frames.push(fromBinary(FrameSchema, frameBytes));
              }
            });
            parser.finish();

            if (info === undefined) {
              throw new Error("Backup stream contained no BackupInfo header");
            }

            return { info, frames, fileBytes: fileSize };
          },
          catch: (cause) =>
            BackupFramingError.make({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        });
      });

      const encryptMainBackupFile = Effect.fn("BackupCrypto.encryptMainBackupFile")(function* (
        filePath: string,
        recoveryKey: Redacted.Redacted<RecoveryKey>,
        backupId: Uint8Array<ArrayBuffer>,
        info: BackupInfo,
        frames: ReadonlyArray<Frame>,
      ): Effect.fn.Return<number, BackupCryptoError | BackupFramingError> {
        const messageKey = yield* deriveMessageBackupKey(recoveryKey, backupId);
        const gzipped = yield* encodePaddedGzip({ info, frames });

        const iv = yield* secureRandom.randomBytes(MAIN_IV_LENGTH);
        const aesKey = yield* Cipher.key(Cipher.aes256Cbc, messageKey.aesKey).pipe(
          Effect.mapError(mapCryptoError("encryptMainBackupFile")),
        );
        const ciphertext = yield* cipher
          .encrypt(aesKey, gzipped, { iv })
          .pipe(Effect.mapError(mapCryptoError("encryptMainBackupFile")));

        const authenticatedPayload = concatBytes([iv, ciphertext]);
        const hmacKey = yield* Mac.key(Mac.hmacSha256, messageKey.hmacKey).pipe(
          Effect.mapError(mapCryptoError("encryptMainBackupFile")),
        );
        const tag = yield* mac
          .sign(hmacKey, authenticatedPayload)
          .pipe(Effect.mapError(mapCryptoError("encryptMainBackupFile")));

        const finalBytes = concatBytes([authenticatedPayload, tag]);
        yield* fs
          .writeFile(filePath, finalBytes)
          .pipe(Effect.mapError(mapCryptoError("writeMainBackupFile")));

        return finalBytes.byteLength;
      });

      return BackupCrypto.of({
        decryptMetadata,
        encryptMetadata,
        deriveMessageBackupKey,
        decryptMainBackupFile,
        encryptMainBackupFile,
      });
    }),
  ).pipe(Layer.provide(WebCryptoDepsLayer));
