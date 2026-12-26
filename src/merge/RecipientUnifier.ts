import { clone, create } from "@bufbuild/protobuf";
import { String as EffectString } from "effect";

import type { BackupSource } from "../domain/BackupTypes.js";
import { bytesEqual, isNonEmptyBytes, toHex } from "../domain/Bytes.js";
import type {
  CallLink,
  Contact,
  DistributionListItem,
  Group,
  Recipient,
  Self,
} from "../proto/gen/Backups_pb.js";
import {
  CallLinkSchema,
  Contact_IdentityState,
  Contact_Visibility,
  ContactSchema,
  DistributionList_PrivacyMode,
  DistributionListItemSchema,
  GroupSchema,
  RecipientSchema,
  ReleaseNotesSchema,
  SelfSchema,
} from "../proto/gen/Backups_pb.js";

export interface UnifiedRecipientsResult {
  readonly recipients: ReadonlyArray<Recipient>;
  readonly recipientIdMapBySource: ReadonlyMap<number, ReadonlyMap<bigint, bigint>>;
  readonly validRecipientIds: ReadonlySet<bigint>;
  readonly selfRecipientId: bigint | undefined;
  readonly releaseNotesRecipientId: bigint | undefined;
  readonly totalInputRecipients: number;
}

interface SourceContactEntry {
  readonly sourceIndex: number;
  readonly priority: number;
  readonly oldId: bigint;
  readonly contact: Contact;
}

interface ContactCluster {
  readonly clusterId: number;
  readonly members: Array<SourceContactEntry>;
  aciHex: string | undefined;
  pniHex: string | undefined;
  e164: bigint | undefined;
  usernameLower: string | undefined;
}

const getAciHex = (contact: Contact): string | undefined =>
  isNonEmptyBytes(contact.aci) ? toHex(contact.aci) : undefined;

const getPniHex = (contact: Contact): string | undefined =>
  isNonEmptyBytes(contact.pni) ? toHex(contact.pni) : undefined;

const getE164 = (contact: Contact): bigint | undefined =>
  contact.e164 !== undefined && contact.e164 > 0n ? contact.e164 : undefined;

const getUsernameLower = (contact: Contact): string | undefined =>
  contact.username !== undefined && contact.username.length > 0
    ? EffectString.toLowerCase(contact.username)
    : undefined;

const mergeContactCluster = (
  cluster: ContactCluster,
  claimedPnis: Set<string>,
  claimedE164s: Set<bigint>,
  claimedUsernames: Set<string>,
): Contact | undefined => {
  // Members are ordered by ascending priority (0 = primary/highest priority).
  const sorted = [...cluster.members].sort((a, b) => a.priority - b.priority);
  const first = sorted[0];
  if (first === undefined) {
    return undefined;
  }

  const merged = clone(ContactSchema, first.contact);

  // Fill in missing fields from lower-priority backups without overwriting primary choices.
  for (let i = 1; i < sorted.length; i++) {
    const entry = sorted[i];
    if (entry === undefined) {
      continue;
    }
    const c = entry.contact;

    if (!isNonEmptyBytes(merged.aci) && isNonEmptyBytes(c.aci)) {
      merged.aci = new Uint8Array(c.aci);
    }
    if (!isNonEmptyBytes(merged.pni) && isNonEmptyBytes(c.pni)) {
      merged.pni = new Uint8Array(c.pni);
    }
    if ((merged.e164 === undefined || merged.e164 === 0n) && c.e164 !== undefined && c.e164 > 0n) {
      merged.e164 = c.e164;
    }
    if (
      (merged.username === undefined || merged.username.length === 0) &&
      c.username !== undefined &&
      c.username.length > 0
    ) {
      merged.username = c.username;
    }
    if (!isNonEmptyBytes(merged.profileKey) && isNonEmptyBytes(c.profileKey)) {
      merged.profileKey = new Uint8Array(c.profileKey);
    }
    if (merged.profileGivenName === undefined && c.profileGivenName !== undefined) {
      merged.profileGivenName = c.profileGivenName;
    }
    if (merged.profileFamilyName === undefined && c.profileFamilyName !== undefined) {
      merged.profileFamilyName = c.profileFamilyName;
    }
    if (!isNonEmptyBytes(merged.identityKey) && isNonEmptyBytes(c.identityKey)) {
      merged.identityKey = new Uint8Array(c.identityKey);
      merged.identityState = c.identityState;
    } else if (
      isNonEmptyBytes(merged.identityKey) &&
      isNonEmptyBytes(c.identityKey) &&
      bytesEqual(merged.identityKey, c.identityKey) &&
      merged.identityState === Contact_IdentityState.DEFAULT &&
      c.identityState === Contact_IdentityState.VERIFIED
    ) {
      merged.identityState = Contact_IdentityState.VERIFIED;
    }
    if (merged.nickname === undefined && c.nickname !== undefined) {
      merged.nickname = { ...c.nickname };
    }
    if (merged.note.length === 0 && c.note.length > 0) {
      merged.note = c.note;
    }
    if (merged.systemGivenName.length === 0 && c.systemGivenName.length > 0) {
      merged.systemGivenName = c.systemGivenName;
    }
    if (merged.systemFamilyName.length === 0 && c.systemFamilyName.length > 0) {
      merged.systemFamilyName = c.systemFamilyName;
    }
    if (merged.systemNickname.length === 0 && c.systemNickname.length > 0) {
      merged.systemNickname = c.systemNickname;
    }
    if (merged.avatarColor === undefined && c.avatarColor !== undefined) {
      merged.avatarColor = c.avatarColor;
    }
    if (!isNonEmptyBytes(merged.keyTransparencyData) && isNonEmptyBytes(c.keyTransparencyData)) {
      merged.keyTransparencyData = new Uint8Array(c.keyTransparencyData);
    }
    if (merged.blocked && merged.blockedAtTimestamp === 0n && c.blockedAtTimestamp > 0n) {
      merged.blockedAtTimestamp = c.blockedAtTimestamp;
    }
    if (
      merged.visibility !== Contact_Visibility.VISIBLE &&
      merged.hiddenAtTimestamp === 0n &&
      c.hiddenAtTimestamp > 0n
    ) {
      merged.hiddenAtTimestamp = c.hiddenAtTimestamp;
    }
    if (merged.sharedName === undefined && c.sharedName !== undefined) {
      merged.sharedName = { ...c.sharedName };
    }
    if (merged.registration.case === undefined && c.registration.case !== undefined) {
      merged.registration = c.registration;
    }
  }

  // Enforce global uniqueness for pni, e164, username required by libsignal validator.
  const pniHex = getPniHex(merged);
  if (pniHex !== undefined) {
    if (claimedPnis.has(pniHex)) {
      merged.pni = undefined;
    } else {
      claimedPnis.add(pniHex);
    }
  }

  const e164 = getE164(merged);
  if (e164 !== undefined) {
    if (claimedE164s.has(e164)) {
      merged.e164 = undefined;
    } else {
      claimedE164s.add(e164);
    }
  }

  const usernameLower = getUsernameLower(merged);
  if (usernameLower !== undefined) {
    if (claimedUsernames.has(usernameLower)) {
      merged.username = undefined;
    } else {
      claimedUsernames.add(usernameLower);
    }
  }

  // Key transparency data is only valid when ACI is present
  if (!isNonEmptyBytes(merged.aci)) {
    merged.keyTransparencyData = undefined;
  }

  // Contact must retain at least one of aci, pni, or e164
  if (
    !isNonEmptyBytes(merged.aci) &&
    !isNonEmptyBytes(merged.pni) &&
    getE164(merged) === undefined
  ) {
    return undefined;
  }

  return merged;
};

const mergeGroup = (existing: Group, incoming: Group): Group => {
  const existingVer = existing.snapshot?.version ?? -1;
  const incomingVer = incoming.snapshot?.version ?? -1;

  // `existing` has higher source priority; only replace snapshot when incoming has strictly newer group revision
  const merged = clone(GroupSchema, existing);
  if (incoming.snapshot !== undefined && incomingVer > existingVer) {
    merged.snapshot = clone(GroupSchema, incoming).snapshot;
  }
  if (merged.avatarColor === undefined && incoming.avatarColor !== undefined) {
    merged.avatarColor = incoming.avatarColor;
  }
  if (merged.blocked && merged.blockedAtTimestamp === 0n && incoming.blockedAtTimestamp > 0n) {
    merged.blockedAtTimestamp = incoming.blockedAtTimestamp;
  }
  return merged;
};

const mergeCallLink = (existing: CallLink, incoming: CallLink): CallLink => {
  const merged = clone(CallLinkSchema, existing);
  if (!isNonEmptyBytes(merged.adminKey) && isNonEmptyBytes(incoming.adminKey)) {
    merged.adminKey = new Uint8Array(incoming.adminKey);
  }
  if (merged.name.length === 0 && incoming.name.length > 0) {
    merged.name = incoming.name;
  }
  if (incoming.expirationMs > merged.expirationMs) {
    merged.expirationMs = incoming.expirationMs;
  }
  return merged;
};

export const unifyRecipients = (
  orderedSources: ReadonlyArray<BackupSource>,
): UnifiedRecipientsResult => {
  const recipientIdMapBySource = new Map<number, Map<bigint, bigint>>();
  for (const source of orderedSources) {
    recipientIdMapBySource.set(source.index, new Map<bigint, bigint>());
  }

  let totalInputRecipients = 0;

  // Collected entries by destination category
  let mergedSelf: Self | undefined;
  const selfRefs: Array<{ readonly sourceIndex: number; readonly oldId: bigint }> = [];

  let hasReleaseNotes = false;
  const releaseNotesRefs: Array<{ readonly sourceIndex: number; readonly oldId: bigint }> = [];

  const contactEntries: Array<SourceContactEntry> = [];

  const groupsByKey = new Map<
    string,
    { group: Group; readonly refs: Array<{ readonly sourceIndex: number; readonly oldId: bigint }> }
  >();

  const callLinksByKey = new Map<
    string,
    {
      callLink: CallLink;
      readonly refs: Array<{ readonly sourceIndex: number; readonly oldId: bigint }>;
    }
  >();

  const distListsByKey = new Map<
    string,
    {
      readonly sourceIndex: number;
      readonly item: DistributionListItem;
      readonly refs: Array<{ readonly sourceIndex: number; readonly oldId: bigint }>;
    }
  >();

  for (let priority = 0; priority < orderedSources.length; priority++) {
    const source = orderedSources[priority];
    if (source === undefined) {
      continue;
    }

    for (const frame of source.frames) {
      if (frame.item.case !== "recipient") {
        continue;
      }
      totalInputRecipients += 1;
      const rec = frame.item.value;

      switch (rec.destination.case) {
        case "self": {
          selfRefs.push({ sourceIndex: source.index, oldId: rec.id });
          if (mergedSelf === undefined) {
            mergedSelf = clone(SelfSchema, rec.destination.value);
          } else if (
            mergedSelf.avatarColor === undefined &&
            rec.destination.value.avatarColor !== undefined
          ) {
            mergedSelf.avatarColor = rec.destination.value.avatarColor;
          }
          break;
        }
        case "releaseNotes": {
          hasReleaseNotes = true;
          releaseNotesRefs.push({ sourceIndex: source.index, oldId: rec.id });
          break;
        }
        case "contact": {
          contactEntries.push({
            sourceIndex: source.index,
            priority,
            oldId: rec.id,
            contact: rec.destination.value,
          });
          break;
        }
        case "group": {
          const group = rec.destination.value;
          const key = toHex(group.masterKey);
          const existing = groupsByKey.get(key);
          if (existing === undefined) {
            groupsByKey.set(key, {
              group: clone(GroupSchema, group),
              refs: [{ sourceIndex: source.index, oldId: rec.id }],
            });
          } else {
            existing.group = mergeGroup(existing.group, group);
            existing.refs.push({ sourceIndex: source.index, oldId: rec.id });
          }
          break;
        }
        case "callLink": {
          const callLink = rec.destination.value;
          const key = toHex(callLink.rootKey);
          const existing = callLinksByKey.get(key);
          if (existing === undefined) {
            callLinksByKey.set(key, {
              callLink: clone(CallLinkSchema, callLink),
              refs: [{ sourceIndex: source.index, oldId: rec.id }],
            });
          } else {
            existing.callLink = mergeCallLink(existing.callLink, callLink);
            existing.refs.push({ sourceIndex: source.index, oldId: rec.id });
          }
          break;
        }
        case "distributionList": {
          const dl = rec.destination.value;
          const key = toHex(dl.distributionId);
          const existing = distListsByKey.get(key);
          if (existing === undefined) {
            distListsByKey.set(key, {
              sourceIndex: source.index,
              item: clone(DistributionListItemSchema, dl),
              refs: [{ sourceIndex: source.index, oldId: rec.id }],
            });
          } else {
            existing.refs.push({ sourceIndex: source.index, oldId: rec.id });
          }
          break;
        }
        case undefined:
          break;
      }
    }
  }

  // Two-phase Contact clustering:
  // Phase A: Cluster all contacts with an ACI by ACI (so ACI clusters gather all known PNI/E164/username).
  // Phase B: Attach non-ACI contacts to matching clusters on PNI -> E164 -> username (without merging conflicting ACIs/PNIs).
  const clusters: Array<ContactCluster> = [];
  const byAci = new Map<string, ContactCluster>();
  const byPni = new Map<string, ContactCluster>();
  const byE164 = new Map<bigint, ContactCluster>();
  const byUsername = new Map<string, ContactCluster>();

  const registerClusterIdentifiers = (cluster: ContactCluster, contact: Contact): void => {
    const aci = getAciHex(contact);
    const pni = getPniHex(contact);
    const e164 = getE164(contact);
    const username = getUsernameLower(contact);

    if (aci !== undefined && cluster.aciHex === undefined) {
      cluster.aciHex = aci;
      byAci.set(aci, cluster);
    }
    if (pni !== undefined && cluster.pniHex === undefined) {
      cluster.pniHex = pni;
      if (!byPni.has(pni)) {
        byPni.set(pni, cluster);
      }
    }
    if (e164 !== undefined && cluster.e164 === undefined) {
      cluster.e164 = e164;
      if (!byE164.has(e164)) {
        byE164.set(e164, cluster);
      }
    }
    if (username !== undefined && cluster.usernameLower === undefined) {
      cluster.usernameLower = username;
      if (!byUsername.has(username)) {
        byUsername.set(username, cluster);
      }
    }
  };

  const createCluster = (entry: SourceContactEntry): ContactCluster => {
    const cluster: ContactCluster = {
      clusterId: clusters.length,
      members: [entry],
      aciHex: undefined,
      pniHex: undefined,
      e164: undefined,
      usernameLower: undefined,
    };
    clusters.push(cluster);
    registerClusterIdentifiers(cluster, entry.contact);
    return cluster;
  };

  const nonAciEntries: Array<SourceContactEntry> = [];
  for (const entry of contactEntries) {
    const aci = getAciHex(entry.contact);
    if (aci === undefined) {
      nonAciEntries.push(entry);
      continue;
    }
    const existing = byAci.get(aci);
    if (existing !== undefined) {
      existing.members.push(entry);
      registerClusterIdentifiers(existing, entry.contact);
    } else {
      createCluster(entry);
    }
  }

  for (const entry of nonAciEntries) {
    const pni = getPniHex(entry.contact);
    const e164 = getE164(entry.contact);
    const username = getUsernameLower(entry.contact);

    let target: ContactCluster | undefined;
    if (pni !== undefined) {
      target = byPni.get(pni);
    }
    if (target === undefined && e164 !== undefined) {
      const candidate = byE164.get(e164);
      if (
        candidate !== undefined &&
        (pni === undefined || candidate.pniHex === undefined || candidate.pniHex === pni)
      ) {
        target = candidate;
      }
    }
    if (target === undefined && username !== undefined) {
      const candidate = byUsername.get(username);
      if (
        candidate !== undefined &&
        (pni === undefined || candidate.pniHex === undefined || candidate.pniHex === pni) &&
        (e164 === undefined || candidate.e164 === undefined || candidate.e164 === e164)
      ) {
        target = candidate;
      }
    }

    if (target !== undefined) {
      target.members.push(entry);
      registerClusterIdentifiers(target, entry.contact);
    } else {
      createCluster(entry);
    }
  }

  // Emit unified recipients in strict dependency order:
  // 1. Self, 2. ReleaseNotes, 3. Contacts, 4. Groups, 5. CallLinks, 6. DistributionLists
  const recipients: Array<Recipient> = [];
  const validRecipientIds = new Set<bigint>();
  let nextRecipientId = 1n;

  const assignId = (
    refs: ReadonlyArray<{ readonly sourceIndex: number; readonly oldId: bigint }>,
    newId: bigint,
  ): void => {
    for (const ref of refs) {
      recipientIdMapBySource.get(ref.sourceIndex)?.set(ref.oldId, newId);
    }
  };

  let selfRecipientId: bigint | undefined;
  if (mergedSelf !== undefined) {
    selfRecipientId = nextRecipientId;
    nextRecipientId += 1n;
    validRecipientIds.add(selfRecipientId);
    assignId(selfRefs, selfRecipientId);
    recipients.push(
      create(RecipientSchema, {
        id: selfRecipientId,
        destination: { case: "self", value: mergedSelf },
      }),
    );
  }

  let releaseNotesRecipientId: bigint | undefined;
  if (hasReleaseNotes) {
    releaseNotesRecipientId = nextRecipientId;
    nextRecipientId += 1n;
    validRecipientIds.add(releaseNotesRecipientId);
    assignId(releaseNotesRefs, releaseNotesRecipientId);
    recipients.push(
      create(RecipientSchema, {
        id: releaseNotesRecipientId,
        destination: { case: "releaseNotes", value: create(ReleaseNotesSchema, {}) },
      }),
    );
  }

  // Sort contact clusters so highest-priority clusters claim global PNI/E164/username first
  const sortedClusters = [...clusters].sort((a, b) => {
    const pa = a.members[0]?.priority ?? Number.MAX_SAFE_INTEGER;
    const pb = b.members[0]?.priority ?? Number.MAX_SAFE_INTEGER;
    return pa !== pb ? pa - pb : a.clusterId - b.clusterId;
  });

  const claimedPnis = new Set<string>();
  const claimedE164s = new Set<bigint>();
  const claimedUsernames = new Set<string>();
  const finalIdByPni = new Map<string, bigint>();
  const finalIdByE164 = new Map<bigint, bigint>();
  const finalIdByUsername = new Map<string, bigint>();

  for (const cluster of sortedClusters) {
    const mergedContact = mergeContactCluster(cluster, claimedPnis, claimedE164s, claimedUsernames);
    if (mergedContact === undefined) {
      // Cluster lost all identifiers to a higher-priority cluster — redirect references to the winner
      const fallbackId =
        (cluster.pniHex !== undefined ? finalIdByPni.get(cluster.pniHex) : undefined) ??
        (cluster.e164 !== undefined ? finalIdByE164.get(cluster.e164) : undefined) ??
        (cluster.usernameLower !== undefined
          ? finalIdByUsername.get(cluster.usernameLower)
          : undefined);
      if (fallbackId !== undefined) {
        assignId(cluster.members, fallbackId);
      }
      continue;
    }

    const id = nextRecipientId;
    nextRecipientId += 1n;
    validRecipientIds.add(id);
    assignId(cluster.members, id);

    const pniHex = getPniHex(mergedContact);
    if (pniHex !== undefined) {
      finalIdByPni.set(pniHex, id);
    }
    const e164 = getE164(mergedContact);
    if (e164 !== undefined) {
      finalIdByE164.set(e164, id);
    }
    const username = getUsernameLower(mergedContact);
    if (username !== undefined) {
      finalIdByUsername.set(username, id);
    }

    recipients.push(
      create(RecipientSchema, {
        id,
        destination: { case: "contact", value: mergedContact },
      }),
    );
  }

  for (const { group, refs } of groupsByKey.values()) {
    const id = nextRecipientId;
    nextRecipientId += 1n;
    validRecipientIds.add(id);
    assignId(refs, id);
    recipients.push(
      create(RecipientSchema, {
        id,
        destination: { case: "group", value: group },
      }),
    );
  }

  for (const { callLink, refs } of callLinksByKey.values()) {
    const id = nextRecipientId;
    nextRecipientId += 1n;
    validRecipientIds.add(id);
    assignId(refs, id);
    recipients.push(
      create(RecipientSchema, {
        id,
        destination: { case: "callLink", value: callLink },
      }),
    );
  }

  // DistributionLists emitted last so every memberRecipientId already exists
  for (const { item, refs, sourceIndex } of distListsByKey.values()) {
    const id = nextRecipientId;
    nextRecipientId += 1n;
    validRecipientIds.add(id);
    assignId(refs, id);

    const sourceMap = recipientIdMapBySource.get(sourceIndex);
    if (item.item.case === "distributionList") {
      const dl = item.item.value;
      const remappedMembers: Array<bigint> = [];
      const seen = new Set<bigint>();
      for (const oldMemberId of dl.memberRecipientIds) {
        const mapped = sourceMap?.get(oldMemberId);
        if (mapped !== undefined && validRecipientIds.has(mapped) && !seen.has(mapped)) {
          seen.add(mapped);
          remappedMembers.push(mapped);
        }
      }
      dl.memberRecipientIds = remappedMembers;

      if (dl.privacyMode === DistributionList_PrivacyMode.ALL) {
        dl.memberRecipientIds = [];
      } else if (
        dl.privacyMode === DistributionList_PrivacyMode.ALL_EXCEPT &&
        dl.memberRecipientIds.length === 0
      ) {
        dl.privacyMode = DistributionList_PrivacyMode.ALL;
      }
    }

    recipients.push(
      create(RecipientSchema, {
        id,
        destination: { case: "distributionList", value: item },
      }),
    );
  }

  return {
    recipients,
    recipientIdMapBySource,
    validRecipientIds,
    selfRecipientId,
    releaseNotesRecipientId,
    totalInputRecipients,
  };
};
