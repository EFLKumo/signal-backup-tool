import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { AccountEntropyPool } from "@signalapp/libsignal-client/dist/AccountKeys.js";
import { MessageBackupKey } from "@signalapp/libsignal-client/dist/MessageBackup.js";
import { Context, Effect, Layer, Redacted } from "effect";
import { Buffer } from "node:buffer";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

import { LOCAL_BACKUP_METADATA_VERSION } from "../domain/BackupTypes.js";
import { toArrayBufferBytes } from "../domain/Bytes.js";
import type { RecoveryKey } from "../domain/RecoveryKey.js";
import { BackupCryptoError, BackupFramingError } from "../errors.js";
import type { BackupInfo, Frame } from "../proto/gen/Backups_pb.js";
import { BackupInfoSchema, FrameSchema } from "../proto/gen/Backups_pb.js";
import { Metadata_EncryptedBackupIdSchema, MetadataSchema } from "../proto/gen/LocalBackup_pb.js";
import { createPaddedGzipIterable, DelimitedFrameParser } from "./Framing.js";

const METADATA_IV_LENGTH = 12;
const MAIN_IV_LENGTH = 16;
const HMAC_LENGTH = 32;
const FORWARD_SECRECY_MAGIC = Buffer.from([0x53, 0x42, 0x41, 0x43, 0x4b, 0x55, 0x50, 0x01]);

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
  ) => Effect.Effect<number, BackupCryptoError>;
}

export class BackupCrypto extends Context.Service<BackupCrypto, BackupCryptoService>()(
  "signal-backup-tool/services/BackupCrypto",
) {}

const makeCtrIv = (iv12: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(16));
  out.set(iv12, 0);
  return out;
};

const deriveMessageBackupKeySync = (
  recoveryKey: Redacted.Redacted<RecoveryKey>,
  backupId: Uint8Array<ArrayBuffer>,
): MessageBackupKey => {
  const backupKey = AccountEntropyPool.deriveBackupKey(Redacted.value(recoveryKey));
  return new MessageBackupKey({ backupKey, backupId });
};

const makeCryptoService = (): BackupCryptoService => {
  const decryptMetadata = Effect.fn("BackupCrypto.decryptMetadata")(function* (
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    metadataBytes: Uint8Array,
  ): Effect.fn.Return<DecodedLocalMetadata, BackupCryptoError> {
    return yield* Effect.try({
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
        const metadataKey = backupKey.deriveLocalBackupMetadataKey();
        const decipher = createDecipheriv("aes-256-ctr", metadataKey, makeCtrIv(encrypted.iv));
        const plain = Buffer.concat([decipher.update(encrypted.encryptedId), decipher.final()]);

        return {
          version: metadata.version,
          backupId: toArrayBufferBytes(plain),
        };
      },
      catch: (cause) =>
        BackupCryptoError.make({
          operation: "decryptMetadata",
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
  });

  const encryptMetadata = Effect.fn("BackupCrypto.encryptMetadata")(function* (
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    backupId: Uint8Array<ArrayBuffer>,
  ): Effect.fn.Return<Uint8Array<ArrayBuffer>, BackupCryptoError> {
    return yield* Effect.try({
      try: () => {
        const backupKey = AccountEntropyPool.deriveBackupKey(Redacted.value(recoveryKey));
        const metadataKey = backupKey.deriveLocalBackupMetadataKey();
        const iv = toArrayBufferBytes(randomBytes(METADATA_IV_LENGTH));
        const cipher = createCipheriv("aes-256-ctr", metadataKey, makeCtrIv(iv));
        const encryptedId = toArrayBufferBytes(
          Buffer.concat([cipher.update(backupId), cipher.final()]),
        );

        const message = create(MetadataSchema, {
          version: LOCAL_BACKUP_METADATA_VERSION,
          backupId: create(Metadata_EncryptedBackupIdSchema, {
            iv,
            encryptedId,
          }),
        });
        return toArrayBufferBytes(toBinary(MetadataSchema, message));
      },
      catch: (cause) =>
        BackupCryptoError.make({
          operation: "encryptMetadata",
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
  });

  const deriveMessageBackupKey = Effect.fn("BackupCrypto.deriveMessageBackupKey")(function* (
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    backupId: Uint8Array<ArrayBuffer>,
  ): Effect.fn.Return<MessageBackupKey, BackupCryptoError> {
    return yield* Effect.try({
      try: () => deriveMessageBackupKeySync(recoveryKey, backupId),
      catch: (cause) =>
        BackupCryptoError.make({
          operation: "deriveMessageBackupKey",
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
  });

  const decryptMainBackupFile = Effect.fn("BackupCrypto.decryptMainBackupFile")(function* (
    filePath: string,
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    backupId: Uint8Array<ArrayBuffer>,
  ): Effect.fn.Return<DecodedMainBackup, BackupCryptoError | BackupFramingError> {
    const messageKey = yield* deriveMessageBackupKey(recoveryKey, backupId);
    const { aesKey, hmacKey } = messageKey;

    const fileSize = yield* Effect.tryPromise({
      try: async () => {
        const info = await stat(filePath);
        return info.size;
      },
      catch: (cause) =>
        BackupCryptoError.make({
          operation: "statMainBackup",
          message: `Failed to stat backup file ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    });

    if (fileSize < MAIN_IV_LENGTH + HMAC_LENGTH + 16) {
      return yield* BackupCryptoError.make({
        operation: "decryptMainBackupFile",
        message: `Backup file is too small (${fileSize} bytes) to contain IV, ciphertext, and HMAC`,
      });
    }

    // Pass 1: Verify HMAC-SHA256 over [0 .. fileSize - 32) against trailing 32 bytes.
    // Also detect unsupported forward-secrecy cloud prefix early.
    yield* Effect.tryPromise({
      try: async () => {
        const hmac = createHmac("sha256", hmacKey);
        const payloadEnd = fileSize - HMAC_LENGTH;

        const payloadStream = createReadStream(filePath, {
          start: 0,
          end: payloadEnd - 1,
        });
        let checkedMagic = false;
        for await (const rawChunk of payloadStream) {
          const chunk = rawChunk as Buffer;
          if (!checkedMagic && chunk.byteLength >= FORWARD_SECRECY_MAGIC.byteLength) {
            checkedMagic = true;
            if (chunk.subarray(0, FORWARD_SECRECY_MAGIC.byteLength).equals(FORWARD_SECRECY_MAGIC)) {
              throw new Error(
                "Backup file has a cloud forward-secrecy prefix (SBACKUP\\x01); local backups do not use forward secrecy tokens",
              );
            }
          }
          hmac.update(chunk);
        }

        const expectedMacParts: Array<Buffer> = [];
        for await (const rawChunk of createReadStream(filePath, {
          start: payloadEnd,
          end: fileSize - 1,
        })) {
          expectedMacParts.push(rawChunk as Buffer);
        }
        const theirMac = Buffer.concat(expectedMacParts);
        const ourMac = hmac.digest();

        if (theirMac.byteLength !== HMAC_LENGTH || !timingSafeEqual(ourMac, theirMac)) {
          throw new Error(
            "HMAC verification failed — recovery key may be incorrect or backup file is corrupted",
          );
        }
      },
      catch: (cause) =>
        BackupCryptoError.make({
          operation: "verifyMac",
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });

    // Pass 2: Read IV, decrypt AES-256-CBC, gunzip, and parse varint-delimited frames.
    const decoded = yield* Effect.tryPromise({
      try: async () => {
        const ivParts: Array<Buffer> = [];
        for await (const rawChunk of createReadStream(filePath, {
          start: 0,
          end: MAIN_IV_LENGTH - 1,
        })) {
          ivParts.push(rawChunk as Buffer);
        }
        const iv = Buffer.concat(ivParts);
        if (iv.byteLength !== MAIN_IV_LENGTH) {
          throw new Error("Failed to read 16-byte IV from backup file");
        }

        const ciphertextEnd = fileSize - HMAC_LENGTH - 1;
        const decipher = createDecipheriv("aes-256-cbc", aesKey, iv);
        const gunzip = createGunzip();
        const parser = new DelimitedFrameParser();

        let info: BackupInfo | undefined;
        const frames: Array<Frame> = [];

        const parseSink = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            try {
              parser.push(chunk, (frameBytes) => {
                if (info === undefined) {
                  info = fromBinary(BackupInfoSchema, frameBytes);
                } else {
                  frames.push(fromBinary(FrameSchema, frameBytes));
                }
              });
              callback();
            } catch (error) {
              callback(error instanceof Error ? error : new Error(String(error)));
            }
          },
          flush(callback) {
            try {
              parser.finish();
              callback();
            } catch (error) {
              callback(error instanceof Error ? error : new Error(String(error)));
            }
          },
        });

        // Consume parseSink so backpressure flows smoothly
        parseSink.resume();

        await pipeline(
          createReadStream(filePath, {
            start: MAIN_IV_LENGTH,
            end: ciphertextEnd,
          }),
          decipher,
          gunzip,
          parseSink,
        );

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

    return decoded;
  });

  const encryptMainBackupFile = Effect.fn("BackupCrypto.encryptMainBackupFile")(function* (
    filePath: string,
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    backupId: Uint8Array<ArrayBuffer>,
    info: BackupInfo,
    frames: ReadonlyArray<Frame>,
  ): Effect.fn.Return<number, BackupCryptoError> {
    const messageKey = yield* deriveMessageBackupKey(recoveryKey, backupId);
    const { aesKey, hmacKey } = messageKey;

    return yield* Effect.tryPromise({
      try: async () => {
        const iv = randomBytes(MAIN_IV_LENGTH);
        const cipher = createCipheriv("aes-256-cbc", aesKey, iv);
        const hmac = createHmac("sha256", hmacKey);

        let totalBytes = 0;

        const prependIvAndMac = new Transform({
          construct(callback) {
            hmac.update(iv);
            totalBytes += iv.byteLength;
            this.push(iv);
            callback();
          },
          transform(chunk: Buffer, _encoding, callback) {
            hmac.update(chunk);
            totalBytes += chunk.byteLength;
            callback(null, chunk);
          },
          flush(callback) {
            const mac = hmac.digest();
            totalBytes += mac.byteLength;
            callback(null, mac);
          },
        });

        const paddedSource = Readable.from(createPaddedGzipIterable(info, frames));
        const sink = createWriteStream(filePath);

        await pipeline(paddedSource, cipher, prependIvAndMac, sink);

        return totalBytes;
      },
      catch: (cause) =>
        BackupCryptoError.make({
          operation: "encryptMainBackupFile",
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
  });

  return BackupCrypto.of({
    decryptMetadata,
    encryptMetadata,
    deriveMessageBackupKey,
    decryptMainBackupFile,
    encryptMainBackupFile,
  });
};

export const BackupCryptoLive: Layer.Layer<BackupCrypto> = Layer.succeed(
  BackupCrypto,
  makeCryptoService(),
);
