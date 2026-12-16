## 14.2.5 (2026-12-15)

- Keep the tracker toolbar controls inside the window when the title and toolbar need separate rows.

## 14.2.4

- Remove the unsupported top-level templates manifest field to eliminate Foundry package warnings. Template files and runtime loading are preserved.

## 14.2.3

- Distribution packaging: Foundry v14 only; public GitHub release delivery.
- Runtime files unchanged from 14.2.2.

## 14.2.2 - Chat Branding and Home Cleanup (2026-11-01)

- Removed the $10 discount pill and referral link from Home.
- Added a compact Muerte's Subsystem Tracker / Core version pill to new suite chat cards, including both card formats. The creating version is saved with the message and does not change after upgrades.
- Prevented repeated clicks on shared chat roll buttons while a roll is pending; buttons recover after success or failure.
- Only Core advances to 14.2.2. Add-on sources and compatibility requirements remain unchanged.

# MST Core Changelog

## 14.2.1 â€” Review fixes (2026-10-15)

- Enable the Core module socket and serialize state updates through the primary active GM; merge unrelated concurrent edits and reject conflicting edits.
- Commit the cache only after successful saves; invalidate for every remote settings update and preserve retries after failure.
- Remap nested import IDs and cross-references, including Reputation source IDs and the active Queue entry.
- Share the check executor between sheet and chat rolls, including Attack strike selection, DCs and Queue notifications.
- Expose per-user UI updates and use content-width containers for responsive subsystem layout.


Canonical suite changelog: `notes/CHANGELOG.md`.

## 14.2.0

- Added shared PF2e level-based default DCs for levels 0â€“25.
- Added world settings for manual DCs, active-party average level, or a fixed level, plus the standard PF2e difficulty adjustments.
- A typed DC always overrides the calculated default; exposed the feature through `game.mst.getDefaultDC()` and `game.mst.dcByLevel()`.
- Unified the public `game.mst` state API with the shared tracker state implementation.
- Restricted migration to the primary active GM to prevent multi-client races.
- Ignored remote-open requests older than 60 seconds.
- Updated Core version and lock guard to `14.2.0`; existing tracker data requires no migration.

## 14.1.7

- Added a horizontally resizable subsystem bookmark bar.
- Persisted the selected width per user and added keyboard resize controls.
- Updated core version and lock guard to `14.1.7`.

## 14.1.6

- Added `mstWithGMOnlyRollMessages`, a hard GM-only chat-message wrapper for blind/GM roll execution.
- The wrapper uses `preCreateChatMessage` to force matching roll messages to `whisper: GM ids` and `blind: true` before creation.
- Applied the wrapper to chat-card roll buttons in `scripts/init.js`.
- Applied the wrapper to app/direct subsystem rolls in `scripts/tracker-app.js`.
- Covered strike/attack rolls, which previously did not pass through the normal roll-mode handling.
- Updated core version and lock guard to `14.1.6`.

## 14.1.5

- Removed the `14.1.4` chat-card behavior that hid/blocked GM-only roll buttons from non-GM clients.
- Restored player access to visible roll buttons on chat cards.
- Updated core version and lock guard to `14.1.5`.

## 14.1.4

- Added a chat-card guard that removed GM-only roll buttons from non-GM clients and refused non-GM execution.
- This was too strict for Influence Discovery checks and was corrected in `14.1.5`.
- Updated core version and lock guard to `14.1.4`.

## 14.1.3

- Version and lock guard update for the Discovery hidden-result fix attempt.
- Later testing showed the result visibility issue was not fully fixed until `14.1.6`.

## 14.1.2

- Suite maintenance release for ASCII-safe chat/import label work.
- Updated core version and lock guard to `14.1.2`.

## 14.0.4

- Fixed main tab collapse behavior so only the header/title/description blocks collapse.
- Tightened shared chat-card layout so skill rows and descriptions stay inside the card.
- Updated version guards, manifests, package defaults, and release bundles to `14.0.4`.

## 14.0.2

- Normalized the core and subsystem suite to lockstep `14.0.2`.
- Provides tracker shell, persistence, subsystem registry, shared schema helpers, visibility model, chat workflow, import/export, diagnostics, and public MST API.
- Refreshed Foundry V13/V14 packaging.

## Pre-14.0.2

- Last recorded standalone core version before suite normalization: `0.5.5.15`.
