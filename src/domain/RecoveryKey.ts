import { AccountEntropyPool } from "@signalapp/libsignal-client/dist/AccountKeys.js";
import { Brand, Effect, Function as Fn, pipe, Redacted, String } from "effect";

import { InvalidRecoveryKeyError } from "../errors.js";

const RECOVERY_KEY_LENGTH = 64;
const RECOVERY_KEY_PATTERN = /^[a-z0-9]{64}$/;

/**
 * Normalizes a Signal recovery key (Account Entropy Pool) from any display or
 * storage representation into the canonical 64-character lowercase `[a-z0-9]`
 * format expected by `libsignal`.
 *
 * Signal clients (2026+) display `'O'` as `'#'` and `'0'` as `'='` to avoid
 * visual ambiguity, grouped into 4-character space-separated chunks.
 */
export const normalizeRecoveryKeyString = (raw: string): string =>
  pipe(
    raw,
    String.replace(/[\s-]+/g, ""),
    String.replace(/#/g, "o"),
    String.replace(/=/g, "0"),
    String.toLowerCase,
  );

export type RecoveryKey = string & Brand.Brand<"RecoveryKey">;

const makeRecoveryKey = Brand.nominal<RecoveryKey>();

export const parseRecoveryKey = Effect.fn("RecoveryKey.parse")(function* (
  raw: string,
): Effect.fn.Return<Redacted.Redacted<RecoveryKey>, InvalidRecoveryKeyError> {
  const normalized = normalizeRecoveryKeyString(raw);

  if (normalized.length !== RECOVERY_KEY_LENGTH) {
    return yield* InvalidRecoveryKeyError.make({
      message: `Recovery key must be ${RECOVERY_KEY_LENGTH} characters after normalization (got ${normalized.length})`,
    });
  }

  if (!RECOVERY_KEY_PATTERN.test(normalized) || !AccountEntropyPool.isValid(normalized)) {
    return yield* InvalidRecoveryKeyError.make({
      message:
        "Recovery key contains invalid characters or failed libsignal AccountEntropyPool validation",
    });
  }

  return Redacted.make(makeRecoveryKey(normalized));
});

export interface FormatRecoveryKeyOptions {
  readonly convertAmbiguousChars?: boolean;
}

export const formatRecoveryKeyForDisplay: {
  (options?: FormatRecoveryKeyOptions): (key: Redacted.Redacted<RecoveryKey>) => string;
  (key: Redacted.Redacted<RecoveryKey>, options?: FormatRecoveryKeyOptions): string;
} = Fn.dual<
  (options?: FormatRecoveryKeyOptions) => (key: Redacted.Redacted<RecoveryKey>) => string,
  (key: Redacted.Redacted<RecoveryKey>, options?: FormatRecoveryKeyOptions) => string
>(
  (args) => Redacted.isRedacted(args[0]),
  (key, options = {}) => {
    const grouped = pipe(
      key,
      Redacted.value,
      String.toUpperCase,
      String.replace(/.{4}(?=.)/g, "$& "),
    );
    if (options.convertAmbiguousChars === true) {
      return pipe(grouped, String.replace(/O/g, "#"), String.replace(/0/g, "="));
    }
    return grouped;
  },
);
