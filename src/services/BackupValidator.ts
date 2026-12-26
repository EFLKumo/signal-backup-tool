import { toBinary } from "@bufbuild/protobuf";
import { InputStream } from "@signalapp/libsignal-client/dist/io.js";
import {
  OnlineBackupValidator,
  Purpose,
  validate,
} from "@signalapp/libsignal-client/dist/MessageBackup.js";
import { Array as EffectArray, Context, Effect, Layer } from "effect";
import type { Redacted } from "effect";
import { Buffer } from "node:buffer";
import { type FileHandle, open, stat } from "node:fs/promises";

import type { RecoveryKey } from "../domain/RecoveryKey.js";
import { BackupCryptoError, BackupValidationError } from "../errors.js";
import type { BackupInfo, Frame } from "../proto/gen/Backups_pb.js";
import { BackupInfoSchema, FrameSchema } from "../proto/gen/Backups_pb.js";
import { BackupCrypto } from "./BackupCrypto.js";

class LibSignalFileInputStream extends InputStream {
  readonly #filePath: string;
  #file: FileHandle | undefined;
  #position = 0;
  #buffer = Buffer.alloc(64 * 1024);
  #initPromise: Promise<FileHandle> | undefined;

  constructor(filePath: string) {
    super();
    this.#filePath = filePath;
  }

  public override async close(): Promise<void> {
    if (this.#initPromise !== undefined) {
      await this.#initPromise;
    }
    await this.#file?.close();
    this.#file = undefined;
  }

  public async read(amount: number): Promise<Buffer<ArrayBuffer>> {
    const file = await this.#ensureOpen();
    if (this.#buffer.byteLength < amount) {
      this.#buffer = Buffer.alloc(amount);
    }
    const { bytesRead } = await file.read(this.#buffer, 0, amount, this.#position);
    this.#position += bytesRead;
    return this.#buffer.subarray(0, bytesRead);
  }

  public async skip(amount: number): Promise<void> {
    this.#position += amount;
  }

  async #ensureOpen(): Promise<FileHandle> {
    if (this.#file !== undefined) {
      return this.#file;
    }
    if (this.#initPromise === undefined) {
      this.#initPromise = open(this.#filePath, "r");
    }
    this.#file = await this.#initPromise;
    return this.#file;
  }
}

export interface BackupValidationReport {
  readonly ok: boolean;
  readonly errorMessage: string | null;
  readonly unknownFieldMessages: ReadonlyArray<string>;
}

export interface BackupValidatorService {
  readonly validateEncryptedFile: (
    filePath: string,
    recoveryKey: Redacted.Redacted<RecoveryKey>,
    backupId: Uint8Array<ArrayBuffer>,
  ) => Effect.Effect<BackupValidationReport, BackupCryptoError | BackupValidationError>;

  readonly validateFramesOnline: (
    info: BackupInfo,
    frames: ReadonlyArray<Frame>,
  ) => Effect.Effect<void, BackupValidationError>;
}

export class BackupValidator extends Context.Service<BackupValidator, BackupValidatorService>()(
  "signal-backup-tool/services/BackupValidator",
) {}

export const BackupValidatorLive: Layer.Layer<BackupValidator, never, BackupCrypto> = Layer.effect(
  BackupValidator,
  Effect.gen(function* () {
    const crypto = yield* BackupCrypto;

    const validateEncryptedFile = Effect.fn("BackupValidator.validateEncryptedFile")(function* (
      filePath: string,
      recoveryKey: Redacted.Redacted<RecoveryKey>,
      backupId: Uint8Array<ArrayBuffer>,
    ): Effect.fn.Return<BackupValidationReport, BackupCryptoError | BackupValidationError> {
      const messageKey = yield* crypto.deriveMessageBackupKey(recoveryKey, backupId);

      const fileSize = yield* Effect.tryPromise({
        try: async () => (await stat(filePath)).size,
        catch: (cause) =>
          BackupValidationError.make({
            message: `Failed to stat ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });

      const outcome = yield* Effect.tryPromise({
        try: () =>
          validate(
            messageKey,
            Purpose.RemoteBackup,
            () => new LibSignalFileInputStream(filePath),
            BigInt(fileSize),
          ),
        catch: (cause) =>
          BackupValidationError.make({
            message: `libsignal validation threw: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });

      return {
        ok: outcome.ok,
        errorMessage: outcome.errorMessage,
        unknownFieldMessages: outcome.unknownFieldMessages,
      };
    });

    const validateFramesOnline = Effect.fn("BackupValidator.validateFramesOnline")(function* (
      info: BackupInfo,
      frames: ReadonlyArray<Frame>,
    ): Effect.fn.Return<void, BackupValidationError> {
      return yield* Effect.try({
        try: () => {
          const infoBytes = toBinary(BackupInfoSchema, info);
          const validator = new OnlineBackupValidator(infoBytes, Purpose.RemoteBackup);
          const errors: Array<string> = [];

          for (let i = 0; i < frames.length; i++) {
            const frame = frames[i];
            if (frame === undefined) {
              continue;
            }
            const frameBytes = toBinary(FrameSchema, frame);
            try {
              validator.addFrame(frameBytes);
            } catch (error) {
              errors.push(
                `Frame #${i} (${frame.item.case ?? "unset"}): ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }

          try {
            validator.finalize();
          } catch (error) {
            errors.push(`Finalize: ${error instanceof Error ? error.message : String(error)}`);
          }

          if (errors.length > 0) {
            throw new Error(EffectArray.join(errors, "\n"));
          }
        },
        catch: (cause) =>
          BackupValidationError.make({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
    });

    return BackupValidator.of({
      validateEncryptedFile,
      validateFramesOnline,
    });
  }),
);
