import { Schema } from "effect";

export class InvalidRecoveryKeyError extends Schema.TaggedError<
  InvalidRecoveryKeyError,
  { readonly brand: unique symbol }
>()("InvalidRecoveryKeyError", {
  message: Schema.String,
}) {}

export class BackupCryptoError extends Schema.TaggedError<
  BackupCryptoError,
  { readonly brand: unique symbol }
>()("BackupCryptoError", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class BackupFramingError extends Schema.TaggedError<
  BackupFramingError,
  { readonly brand: unique symbol }
>()("BackupFramingError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class BackupIoError extends Schema.TaggedError<
  BackupIoError,
  { readonly brand: unique symbol }
>()("BackupIoError", {
  path: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class BackupStructureError extends Schema.TaggedError<
  BackupStructureError,
  { readonly brand: unique symbol }
>()("BackupStructureError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export class BackupValidationError extends Schema.TaggedError<
  BackupValidationError,
  { readonly brand: unique symbol }
>()("BackupValidationError", {
  message: Schema.String,
  unknownFieldMessages: Schema.String.pipe(Schema.Array, Schema.optional),
}) {}

export class BackupMergeError extends Schema.TaggedError<
  BackupMergeError,
  { readonly brand: unique symbol }
>()("BackupMergeError", {
  message: Schema.String,
}) {}

export type SignalBackupError =
  | InvalidRecoveryKeyError
  | BackupCryptoError
  | BackupFramingError
  | BackupIoError
  | BackupStructureError
  | BackupValidationError
  | BackupMergeError;
