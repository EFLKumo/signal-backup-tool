import { createHash } from "node:crypto";

export const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

export const fromHex = (hex: string): Uint8Array<ArrayBuffer> => {
  const buf = Buffer.from(hex, "hex");
  const out = new Uint8Array(new ArrayBuffer(buf.byteLength));
  out.set(buf);
  return out;
};

export const toArrayBufferBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
};

export const bytesEqual = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean => {
  if (a === undefined && b === undefined) {
    return true;
  }
  if (a === undefined || b === undefined || a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
};

export const isNonEmptyBytes = (bytes: Uint8Array | undefined): bytes is Uint8Array =>
  bytes !== undefined && bytes.byteLength > 0;

export const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

export const sha256 = (data: Uint8Array): Uint8Array<ArrayBuffer> => {
  const digest = createHash("sha256").update(data).digest();
  return toArrayBufferBytes(digest);
};

/**
 * Computes Signal's local backup encrypted attachment filename:
 * `hex(sha256(plaintextHash || localKey))`.
 */
export const computeLocalBackupMediaName = (
  plaintextHash: Uint8Array,
  localKey: Uint8Array,
): string => toHex(sha256(concatBytes([plaintextHash, localKey])));
