#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";

import { cliCommand } from "./cli/Commands.js";
import { BackupCryptoLive } from "./services/BackupCrypto.js";
import { BackupMergerLive } from "./services/BackupMerger.js";
import { BackupValidatorLive } from "./services/BackupValidator.js";
import { LocalBackupStoreLive } from "./services/LocalBackupStore.js";

const AppLayer = BackupMergerLive.pipe(
  Layer.provideMerge(LocalBackupStoreLive),
  Layer.provideMerge(BackupValidatorLive),
  Layer.provideMerge(BackupCryptoLive),
  Layer.provideMerge(NodeServices.layer),
);

const program = cliCommand.pipe(
  Command.run({ version: "1.0.0" }),
  // @effect-diagnostics-next-line strictEffectProvide:off
  Effect.provide(AppLayer),
);

NodeRuntime.runMain(program);
