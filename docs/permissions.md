# Permissions & DJ Access Control

**Rainfall Music** enforces server-side Role-Based Access Control ([packages/core/access.ts](../packages/core/access.ts)) for every slash command, prefix command, voice control panel interaction, and dashboard action without requiring Discord's `Administrator` permission.

## Access Hierarchy

1. **Bot Operators (`OWNER_IDS`)**: Required for all `/dev` commands (server Administrators cannot run `/dev` unless listed in `OWNER_IDS`).
2. **Elevated Server Managers**: Members holding Discord `Administrator`, `ManageGuild`, or a role listed in `managerRoleIds` automatically pass `grants()` (including overriding explicit role `false` denies) and can modify `/setup` and `/prefix` settings.
3. **DJ Roles (`djRoleIds`)**: Configured via `/setup dj` (`set`, `add`, `remove`, or `/setup advanced key:djRoleIds`).
4. **Role Permission Overrides (`overrides`)**: Per-role allow/deny rules configurable via `/setup permissions`:
   - Keys: `play`, `skip`, `stop`, `pause`, `volume`, `filters`, `queue`, `move`, `settings`, `playlist`, `stay247`, `noprefix`.
   - **Deny-Wins Inheritance (for non-elevated members)**: If any of a member's roles sets a permission key to `false`, access is denied even if another role sets `true` or is a DJ role.
   - `stay247` gates `/setup 247`; `noprefix` permits toggling one's own no-prefix mode without full `settings` access; `playlist` defaults to allow unless explicitly denied.
5. **Regular Listeners**:
   - When `djOnly` is `false` (default): members inside the active voice channel can run playback requests (`play`, `playnext`, `join`, `voteskip`, `autoplay`, `loop`, `fairqueue`, `crossfade`, `radio`), pause/skip tracks they requested, and control the player when they are the sole human listener (if no DJ roles are set).
   - Non-requesters can use `/voteskip` (and the panel `Vote skip` control) toward the configurable `votePercent` threshold (default `50%`).
   - When `djOnly` is `true`: non-DJ listeners cannot mutate playback unless granted role overrides.

## Voice Channel, Channel Blocklist & Privacy Guards

- **Blocked Voice Channels (`restrictedChannels`)**: Configured via `/setup advanced` to block bot music playback inside designated voice rooms.
- **Same Voice Channel Check**: Playback controls require membership in the active voice channel (except `/move` when authorized via `move` permission).
- **Channel Visibility Isolation**: Commands reading active session details (`/nowplaying`, `/stats`, `/queue view`, `/favorites`, `/lyrics`, `/recommend`, `/discover`) check Discord `ViewChannel` on the active voice channel — protecting hidden voice channels on Discord and the web dashboard.
- **Audit Trail**: Configuration and playback actions write to PostgreSQL (`AuditLog`) and optionally post redacted audit lines to `logChannelId`.
