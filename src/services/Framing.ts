import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { flushInterval, paddingSize } from "@signalapp/libsignal-client/dist/MessageBackup.js";
import { Effect } from "effect";
import { Buffer } from "node:buffer";
import { createGzip, gunzip } from "node:zlib";

import { concatBytes, toArrayBufferBytes } from "../domain/Bytes.js";
import { BackupFramingError } from "../errors.js";
import type { BackupInfo, Frame } from "../proto/gen/Backups_pb.js";
import { BackupInfoSchema, FrameSchema } from "../proto/gen/Backups_pb.js";
import { FilesFrameSchema } from "../proto/gen/LocalBackup_pb.js";

const MAX_FRAME_LENGTH = 64 * 1024 * 1024;

export const encodeVarint32 = (len: number): Uint8Array<ArrayBuffer> => {
  if (len < 0x80) {
    const out = new Uint8Array(new ArrayBuffer(1));
    out[0] = len;
    return out;
  }
  if (len < 0x4000) {
    const out = new Uint8Array(new ArrayBuffer(2));
    out[0] = 0x80 | (len & 0x7f);
    out[1] = len >>> 7;
    return out;
  }
  if (len < 0x200000) {
    const out = new Uint8Array(new ArrayBuffer(3));
    out[0] = 0x80 | (len & 0x7f);
    out[1] = 0x80 | ((len >>> 7) & 0x7f);
    out[2] = len >>> 14;
    return out;
  }
  if (len < 0x10000000) {
    const out = new Uint8Array(new ArrayBuffer(4));
    out[0] = 0x80 | (len & 0x7f);
    out[1] = 0x80 | ((len >>> 7) & 0x7f);
    out[2] = 0x80 | ((len >>> 14) & 0x7f);
    out[3] = len >>> 21;
    return out;
  }
  const out = new Uint8Array(new ArrayBuffer(5));
  out[0] = 0x80 | (len & 0x7f);
  out[1] = 0x80 | ((len >>> 7) & 0x7f);
  out[2] = 0x80 | ((len >>> 14) & 0x7f);
  out[3] = 0x80 | ((len >>> 21) & 0x7f);
  out[4] = len >>> 28;
  return out;
};

export const encodeDelimited = (payload: Uint8Array): Uint8Array<ArrayBuffer> => {
  const prefix = encodeVarint32(payload.byteLength);
  const out = new Uint8Array(new ArrayBuffer(prefix.byteLength + payload.byteLength));
  out.set(prefix, 0);
  out.set(payload, prefix.byteLength);
  return out;
};

type ParserState =
  | { readonly kind: "prefix"; size: number; value: number }
  | { readonly kind: "frame"; remaining: number; readonly parts: Array<Uint8Array> };

/**
 * Incremental varint-delimited protobuf frame reader.
 */
export class DelimitedFrameParser {
  #state: ParserState = { kind: "prefix", size: 0, value: 0 };

  public push(chunk: Uint8Array, onFrame: (frame: Uint8Array) => void): void {
    let offset = 0;
    while (offset < chunk.byteLength) {
      if (this.#state.kind === "prefix") {
        const byte = chunk[offset];
        if (byte === undefined) {
          break;
        }
        offset += 1;

        const isLast = (byte & 0x80) === 0;
        const value = byte & 0x7f;
        this.#state.value |= value << (7 * this.#state.size);
        this.#state.size += 1;

        if (this.#state.size > 5) {
          throw new Error("Varint32 delimiter overflow");
        }

        if (isLast) {
          const frameLength = this.#state.value >>> 0;
          if (frameLength > MAX_FRAME_LENGTH) {
            throw new Error(`Frame length ${frameLength} exceeds maximum ${MAX_FRAME_LENGTH}`);
          }
          if (frameLength === 0) {
            this.#state = { kind: "prefix", size: 0, value: 0 };
            onFrame(new Uint8Array(0));
          } else {
            this.#state = { kind: "frame", remaining: frameLength, parts: [] };
          }
        }
      } else {
        const toTake = Math.min(this.#state.remaining, chunk.byteLength - offset);
        const slice = chunk.subarray(offset, offset + toTake);
        offset += toTake;
        this.#state.remaining -= toTake;
        this.#state.parts.push(slice);

        if (this.#state.remaining === 0) {
          const frame =
            this.#state.parts.length === 1
              ? (this.#state.parts[0] ?? new Uint8Array(0))
              : Buffer.concat(this.#state.parts);
          this.#state = { kind: "prefix", size: 0, value: 0 };
          onFrame(frame);
        }
      }
    }
  }

  public finish(): void {
    if (this.#state.kind === "frame") {
      throw new Error(`Truncated frame: ${this.#state.remaining} bytes remaining`);
    }
    if (this.#state.size !== 0) {
      throw new Error("Truncated varint32 frame length prefix");
    }
  }
}

export const decodeFilesManifest = (bytes: Uint8Array): Array<string> => {
  const parser = new DelimitedFrameParser();
  const mediaNames: Array<string> = [];
  parser.push(bytes, (frameBytes) => {
    const frame = fromBinary(FilesFrameSchema, frameBytes);
    if (frame.item.case === "mediaName" && frame.item.value.length > 0) {
      mediaNames.push(frame.item.value);
    }
  });
  parser.finish();
  return mediaNames;
};

export const encodeFilesManifest = (mediaNames: Iterable<string>): Uint8Array<ArrayBuffer> => {
  const parts: Array<Uint8Array> = [];
  let total = 0;
  for (const mediaName of mediaNames) {
    const frame = create(FilesFrameSchema, {
      item: { case: "mediaName", value: mediaName },
    });
    const encoded = encodeDelimited(toBinary(FilesFrameSchema, frame));
    parts.push(encoded);
    total += encoded.byteLength;
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const generateFlushOffsets = function* (
  estimatedUncompressedBytes?: bigint,
): Generator<bigint, never, void> {
  let offset = 0n;
  for (;;) {
    const interval = flushInterval(offset, estimatedUncompressedBytes);
    offset += interval;
    yield offset;
  }
};

export interface EncodePaddedGzipInput {
  readonly info: BackupInfo;
  readonly frames: ReadonlyArray<Frame>;
}

/**
 * Produces Signal's side-channel-resistant padded gzip payload for a backup:
 * - DEFLATE flush after `BackupInfo`
 * - DEFLATE flush before & after `account` and `recipient` frames
 * - DEFLATE flush before the `chatItem` region and at `libsignal.flushInterval` offsets
 * - Zero-byte trailer of `libsignal.paddingSize(largestBlock, compressedLength)` bytes
 */
export const encodePaddedGzip = (
  input: EncodePaddedGzipInput,
): Effect.Effect<Uint8Array<ArrayBuffer>, BackupFramingError> =>
  Effect.callback<Uint8Array<ArrayBuffer>, BackupFramingError>((resume) => {
    let largestBlock = 0n;
    let currentBlock = 0n;

    const recordBlock = () => {
      if (currentBlock > largestBlock) {
        largestBlock = currentBlock;
      }
      currentBlock = 0n;
    };

    // Build discrete DEFLATE flush blocks up front so feeding `createGzip` respects
    // backpressure cleanly without async functions or manual Promises.
    const infoEncoded = encodeDelimited(toBinary(BackupInfoSchema, input.info));
    const frameEncodings: Array<{
      readonly frame: Frame;
      readonly bytes: Uint8Array<ArrayBuffer>;
    }> = [];
    let estimatedTotal = BigInt(infoEncoded.byteLength);

    for (const frame of input.frames) {
      const encoded = encodeDelimited(toBinary(FrameSchema, frame));
      estimatedTotal += BigInt(encoded.byteLength);
      frameEncodings.push({ frame, bytes: encoded });
    }

    const flushOffsets = generateFlushOffsets(estimatedTotal);
    let flushOffset = flushOffsets.next().value;
    let chatItemsBytes = 0n;

    const blocks: Array<Buffer> = [];
    let pending: Array<Uint8Array> = [infoEncoded];

    const commitBlock = () => {
      blocks.push(pending.length > 0 ? Buffer.concat(pending) : Buffer.alloc(0));
      pending = [];
    };

    // Flush after BackupInfo header
    commitBlock();

    for (const { bytes, frame } of frameEncodings) {
      const isAccountOrRecipient = frame.item.case === "account" || frame.item.case === "recipient";
      const isChatItem = frame.item.case === "chatItem";
      let flushBeforeAfter = isAccountOrRecipient;

      if (chatItemsBytes === 0n && isChatItem) {
        commitBlock();
      } else if (chatItemsBytes !== 0n && !isChatItem) {
        flushBeforeAfter = true;
        recordBlock();
      }

      if (flushBeforeAfter) {
        commitBlock();
      }

      if (!isChatItem) {
        pending.push(bytes);
      } else {
        let remaining: Uint8Array = bytes;
        while (remaining.byteLength > 0) {
          const cutOffset = Number(flushOffset - chatItemsBytes);
          const slice = remaining.subarray(0, cutOffset);
          pending.push(slice);
          chatItemsBytes += BigInt(slice.byteLength);
          currentBlock += BigInt(slice.byteLength);

          if (remaining.byteLength === slice.byteLength) {
            break;
          }

          remaining = remaining.subarray(slice.byteLength);
          flushOffset = flushOffsets.next().value;
          recordBlock();
          commitBlock();
        }
      }

      if (flushBeforeAfter) {
        commitBlock();
      }
    }

    recordBlock();
    const tail = pending.length > 0 ? Buffer.concat(pending) : Buffer.alloc(0);

    const gzip = createGzip();
    const compressedChunks: Array<Uint8Array> = [];
    let compressedLength = 0n;
    let blockIdx = 0;
    let finished = false;

    const fail = (cause: unknown) => {
      if (finished) {
        return;
      }
      finished = true;
      resume(
        Effect.fail(
          BackupFramingError.make({
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
        ),
      );
    };

    const pump = () => {
      while (blockIdx < blocks.length) {
        const block = blocks[blockIdx];
        blockIdx += 1;
        if (block !== undefined && block.byteLength > 0) {
          const ok = gzip.write(block);
          gzip.flush();
          if (!ok) {
            gzip.once("drain", pump);
            return;
          }
        } else {
          gzip.flush();
        }
      }
      if (tail.byteLength > 0) {
        gzip.end(tail);
      } else {
        gzip.end();
      }
    };

    gzip.on("data", (chunk: Uint8Array) => {
      compressedChunks.push(chunk);
      compressedLength += BigInt(chunk.byteLength);
    });

    gzip.on("error", fail);

    gzip.on("end", () => {
      if (finished) {
        return;
      }
      finished = true;
      const padLen = Number(paddingSize(largestBlock, compressedLength));
      const padding = new Uint8Array(padLen);
      resume(Effect.succeed(concatBytes([...compressedChunks, padding])));
    });

    pump();

    return Effect.sync(() => {
      if (!finished) {
        gzip.destroy();
      }
    });
  });

export const gunzipBytes = (
  compressed: Uint8Array,
): Effect.Effect<Uint8Array<ArrayBuffer>, BackupFramingError> =>
  Effect.callback<Uint8Array<ArrayBuffer>, BackupFramingError>((resume) => {
    gunzip(compressed, (error, result) => {
      if (error !== null) {
        resume(
          Effect.fail(
            BackupFramingError.make({
              message: error.message,
              cause: error,
            }),
          ),
        );
        return;
      }
      resume(Effect.succeed(toArrayBufferBytes(result)));
    });
  });
