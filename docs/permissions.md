# Permissions & DJ Access Control

Sonata implements fine-grained Role-Based Access Control (`packages/core/access.ts`) without requiring Discord's `Administrator` permission.

## Access Hierarchy

1. **Bot Operators (`OWNER_IDS`)**: Required for all `/dev` commands (even server Administrators cannot run `/dev`).
2. **Server Administrators & Managers**: Members with Discord `Administrator`, `ManageGuild`, or a role listed in `managerRoleIds` bypass DJ restrictions and can run `/setup` commands.
3. **DJ Roles (`djRoleIds`)**: Configured via `/setup dj` (`set`, `add`, `remove`) or `/setup advanced key:djRoleIds`.
4. **Role Permission Overrides (`overrides`)**: Explicit `allow` / `deny` rules per role and permission key via `/setup permissions`:
   - Keys: `play`, `skip`, `stop`, `pause`, `volume`, `filters`, `queue`, `move`, `settings`, `playlist`, `stay247`, `noprefix`.
   - **Deny-Wins Inheritance**: If a member holds multiple roles and _any_ role has an explicit `false` override for a permission, access is denied even if another role grants `true` or is a DJ role.
5. **Regular Listeners**:
   - When `djOnly` is `false` (default): users in the active voice channel can play music, pause/skip tracks they requested, and control the player when they are the sole human listener (if no DJ roles are configured).
   - Non-requesters can trigger `/voteskip` toward the configurable `votePercent` threshold (default `50%`).
   - When `djOnly` is `true`: only DJs/managers/admins (or roles with explicit overrides) can control playback.

## Voice Channel & Privacy Guards

- Users must be inside the bot's active voice channel to use playback controls (except `/move` when granted `move` permission).
- Commands inspecting active state (`/nowplaying`, `/stats`, `/queue view`, etc.) verify `ViewChannel` permission on the active voice channel — preventing leaks of hidden/private voice rooms through commands or the web dashboard.
- Sensitive operations write to both the PostgreSQL `AuditLog` table and an optional Discord `logChannelId`.
