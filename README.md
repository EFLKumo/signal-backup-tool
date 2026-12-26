# signal-backup-merger

A TypeScript CLI and library to merge, deduplicate, inspect, and validate **Signal Local Backups** so chat histories scattered across multiple devices can be combined into a single backup importable by Signal clients.

## Features

- **Full Signal Local Backup v2 Compatibility**: Reads and writes Signal's official local backup folder layout, including side-channel-resistant padded-gzip DEFLATE framing.
- **Official `libsignal` Validation**: Validates merged backups with both `OnlineBackupValidator` (frame-level) and `MessageBackup.validate` (full encrypted archive) from `@signalapp/libsignal-client` before atomically committing the output snapshot.
- **Intelligent Deduplication & Conflict Resolution**:
  - **Recipients**: Unifies `Self`, `ReleaseNotes`, `Group` (by `masterKey`, selecting the highest `snapshot.version`), `CallLink` (by `rootKey`, preserving `adminKey`), `DistributionList` (by `distributionId`), and `Contact` (multi-key clustering by `aci`, `pni`, `e164`, and `username` with global uniqueness enforcement).
  - **Chats & Styles**: Unifies chats per recipient, deduplicates and remaps `CustomChatColor` IDs, and normalizes `pinnedOrder` to unique ascending values.
  - **Messages**: Deduplicates messages across devices while collapsing edit histories, upgrading delivery states, merging read flags and per-author reactions, remapping every cross-frame reference, and ordering globally by effective receive timestamp.
  - **Attachments**: Enriches pointers missing a local file with an available `localKey` from another backup, copies deduplicated encrypted media blobs into `files/<xx>/<hash>`, and writes the exact `files` manifest.
  - **Deleted vs. Content Policy**: Configurable `--deleted-conflict`.
  - **Key Rotation Support**: Supports a single shared recovery key or distinct per-input recovery keys.

## Usage

```bash
pnpm dlx signal-backup-merger
```

### Merge multiple backups

```bash
# Shared recovery key (supports Signal's formatted recovery_key.txt with spaces, '#' and '=')
pnpx signal-backup-merger merge ./BackupDeviceA ./BackupDeviceB \
  -o ./MergedSignalBackups \
  -f ./recovery_key.txt

# Distinct recovery keys per input backup, explicitly choosing primary backup (0-based)
pnpx signal-backup-merger merge ./BackupOld ./BackupNew \
  -o ./MergedSignalBackups \
  -f ./old_key.txt -f ./new_key.txt \
  --primary 1

# Dry-run merge + libsignal OnlineBackupValidator check without writing files
pnpx signal-backup-merger merge ./BackupA ./BackupB \
  -o ./MergedSignalBackups \
  -f ./recovery_key.txt \
  --dry-run
```

### Inspect a backup

```bash
pnpx signal-backup-merger inspect ./SignalBackups -f ./recovery_key.txt
pnpx signal-backup-merger inspect ./SignalBackups -f ./recovery_key.txt --json
```

### Validate a backup with `libsignal`

```bash
pnpx signal-backup-merger validate ./MergedSignalBackups -f ./recovery_key.txt
```

## Importing into Signal

The merged output directory has the exact structure Signal expects:

```text
MergedSignalBackups/
  files/
    <2-hex-prefix>/<64-hex-media-name>
  signal-backup-YYYY-MM-DD-HH-MM-SS/
    main
    metadata
    files
```

Point Signal Desktop or Signal Android at the generated `signal-backup-YYYY-MM-DD-HH-MM-SS` snapshot directory (keeping the sibling `files/` folder intact) and use the primary backup's recovery key to restore.

## Development

```bash
pnpm run proto:gen   # Regenerate src/proto/gen/*.ts from protos/*.proto
pnpm run typecheck   # Type-check with TypeScript 7 + @effect/tsgo
pnpm run lint        # Run oxlint
pnpm run fmt:check   # Check formatting with oxfmt
pnpm test            # Run @effect/vitest test suite
```
