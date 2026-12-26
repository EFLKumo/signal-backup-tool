import { toBinary } from "@bufbuild/protobuf";
import { InputStream } from "@signalapp/libsignal-client/dist/io.js";
import {
  OnlineBackupValidator,
  Purpose,
  validate,
} from "@signalapp/libsignal-client/dist/MessageBackup.js";
import { Array as EffectArray, Context, Effect, FileSystem, Layer } from "effect";
import type { Redacted } from "effect";

import { toArrayBufferBytes } from "../domain/Bytes.js";
import type { RecoveryKey } from "../domain/RecoveryKey.js";
import { BackupCryptoError, BackupValidationError } from "../errors.js";
import type { BackupInfo, Frame } from "../proto/gen/Backups_pb.js";
import { BackupInfoSchema, FrameSchema } from "../proto/gen/Backups_pb.js";
import { BackupCrypto } from "./BackupCrypto.js";

class LibSignalBytesInputStream extends InputStream {
  readonly #bytes: Uint8Array<ArrayBuffer>;
  #position = 0;

  constructor(bytes: Uint8Array<ArrayBuffer>) {
    super();
    this.#bytes = bytes;
  }

  public override close(): Promise<void> {
    return Promise.resolve();
  }

  public read(amount: number): Promise<Uint8Array<ArrayBuffer>> {
    const end = Math.min(this.#bytes.byteLength, this.#position + amount);
    const slice = this.#bytes.subarray(this.#position, end);
    this.#position = end;
    return Promise.resolve(slice);
  }

  public skip(amount: number): Promise<void> {
    this.#position = Math.min(this.#bytes.byteLength, this.#position + amount);
    return Promise.resolve();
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
  "signal-backup-merger/services/BackupValidator",
) {}

export const BackupValidatorLive: Layer.Layer<
  BackupValidator,
  never,
  BackupCrypto | FileSystem.FileSystem
> = Layer.effect(
  BackupValidator,
  Effect.gen(function* () {
    const crypto = yield* BackupCrypto;
    const fs = yield* FileSystem.FileSystem;

    const validateEncryptedFile = Effect.fn("BackupValidator.validateEncryptedFile")(function* (
      filePath: string,
      recoveryKey: Redacted.Redacted<RecoveryKey>,
      backupId: Uint8Array<ArrayBuffer>,
    ): Effect.fn.Return<BackupValidationReport, BackupCryptoError | BackupValidationError> {
      const messageKey = yield* crypto.deriveMessageBackupKey(recoveryKey, backupId);

      const rawBytes = yield* fs.readFile(filePath).pipe(
        Effect.mapError((cause) =>
          BackupValidationError.make({
            message: `Failed to read ${filePath} for validation: ${cause.message}`,
          }),
        ),
      );
      const bytes = toArrayBufferBytes(rawBytes);

      const outcome = yield* Effect.tryPromise({
        try: () =>
          validate(
            messageKey,
            Purpose.RemoteBackup,
            () => new LibSignalBytesInputStream(bytes),
            BigInt(bytes.byteLength),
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
