import { clone } from "@bufbuild/protobuf";
import { Array as EffectArray } from "effect";

import type { BackupSource } from "../domain/BackupTypes.js";
import type { ChatStyle_CustomChatColor } from "../proto/gen/Backups_pb.js";
import { ChatStyle_CustomChatColorSchema } from "../proto/gen/Backups_pb.js";

export interface UnifiedColorsResult {
  readonly customChatColors: ReadonlyArray<ChatStyle_CustomChatColor>;
  readonly colorIdMapBySource: ReadonlyMap<number, ReadonlyMap<bigint, bigint>>;
}

const colorFingerprint = (color: ChatStyle_CustomChatColor): string => {
  switch (color.color.case) {
    case "solid":
      return `solid:${color.color.value}`;
    case "gradient": {
      const g = color.color.value;
      const colors = EffectArray.join(
        EffectArray.map(g.colors, (c) => `${c}`),
        ",",
      );
      const positions = EffectArray.join(
        EffectArray.map(g.positions, (p) => `${p}`),
        ",",
      );
      return `gradient:${g.angle}:${colors}:${positions}`;
    }
    case undefined:
      return "unset";
  }
};

export const unifyCustomChatColors = (
  orderedSources: ReadonlyArray<BackupSource>,
): UnifiedColorsResult => {
  const fingerprintToNewId = new Map<string, bigint>();
  const customChatColors: Array<ChatStyle_CustomChatColor> = [];
  const colorIdMapBySource = new Map<number, Map<bigint, bigint>>();
  let nextId = 1n;

  for (const source of orderedSources) {
    const sourceMap = new Map<bigint, bigint>();
    colorIdMapBySource.set(source.index, sourceMap);

    let accountColors: ReadonlyArray<ChatStyle_CustomChatColor> = [];
    for (const frame of source.frames) {
      if (frame.item.case === "account") {
        accountColors = frame.item.value.accountSettings?.customChatColors ?? [];
        break;
      }
    }

    for (const color of accountColors) {
      const fp = colorFingerprint(color);
      let newId = fingerprintToNewId.get(fp);
      if (newId === undefined) {
        newId = nextId;
        nextId += 1n;
        fingerprintToNewId.set(fp, newId);
        const copy = clone(ChatStyle_CustomChatColorSchema, color);
        copy.id = newId;
        customChatColors.push(copy);
      }
      sourceMap.set(color.id, newId);
    }
  }

  return {
    customChatColors,
    colorIdMapBySource,
  };
};
