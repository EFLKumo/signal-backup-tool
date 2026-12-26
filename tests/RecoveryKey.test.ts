import { assert, describe, it } from "@effect/vitest";
import { AccountEntropyPool } from "@signalapp/libsignal-client/dist/AccountKeys.js";
import { Effect, Exit, pipe, Redacted, String as EffectString } from "effect";

import {
  formatRecoveryKeyForDisplay,
  normalizeRecoveryKeyString,
  parseRecoveryKey,
} from "../src/domain/RecoveryKey.js";

describe("RecoveryKey", () => {
  it.effect("parses a canonical 64-character lowercase AEP", () =>
    Effect.gen(function* () {
      const aep = AccountEntropyPool.generate();
      const parsed = yield* parseRecoveryKey(aep);
      assert.strictEqual(Redacted.value(parsed), aep);
    }),
  );

  it.effect("normalizes Signal 2026 display format with spaces, '#', and '='", () =>
    Effect.gen(function* () {
      const aep = `o0${EffectString.slice(2)(AccountEntropyPool.generate())}`;
      const parsed = yield* parseRecoveryKey(aep);
      const displayed = formatRecoveryKeyForDisplay(parsed, { convertAmbiguousChars: true });
      assert.isTrue(EffectString.startsWith("#=")(displayed));
      assert.isTrue(EffectString.includes(" ")(displayed));

      const reparsed = yield* parseRecoveryKey(`  ${displayed}\n`);
      assert.strictEqual(Redacted.value(reparsed), aep);
    }),
  );

  it.effect("handles hyphen-separated and uppercase keys", () =>
    Effect.gen(function* () {
      const aep = AccountEntropyPool.generate();
      const hyphenated = pipe(
        aep,
        EffectString.toUpperCase,
        EffectString.replace(/.{4}(?=.)/g, "$&-"),
      );
      assert.strictEqual(normalizeRecoveryKeyString(hyphenated), aep);
      const parsed = yield* parseRecoveryKey(hyphenated);
      assert.strictEqual(Redacted.value(parsed), aep);
    }),
  );

  it.effect("rejects keys of invalid length with InvalidRecoveryKeyError", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(parseRecoveryKey("short-key"));
      assert.isTrue(Exit.isFailure(exit));
    }),
  );

  it.effect("rejects 64-character strings with illegal symbols", () =>
    Effect.gen(function* () {
      const bad = EffectString.repeat(64)("!");
      const exit = yield* Effect.exit(parseRecoveryKey(bad));
      assert.isTrue(Exit.isFailure(exit));
    }),
  );
});
