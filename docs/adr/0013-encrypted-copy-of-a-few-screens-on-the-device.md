---
status: accepted
---

# A few screens keep an encrypted copy on the device for eight hours

Sentinel used to keep HR data in memory only, so every reload started from empty
screens. The owner approved (2026-12-29) keeping an encrypted copy on the device
for at most eight hours, so that Home and Expiry paint at once and refresh
behind. The service worker still caches no API answer.

## Decision

- `frontend/src/lib/deviceCache.ts` stores one AES-GCM snapshot in IndexedDB.
- The key comes with `/auth/me` and `/auth/login` (`no-store`). The server
  derives it from the raw session token, the password hash, the role and the
  effective capabilities. The page keeps it in memory only and never stores it.
- Nothing is painted before `/auth/me` has confirmed the session.
- Only named queries are kept: capabilities, the Home layout and summary, record
  categories and counts, approval counts, and the Expiry board (names, document
  type and date). Mail, violation and record rows are removed from the summaries
  first. Records, employees, permits and mail lists are not kept.
- A result is painted for at most eight hours after the server gave it and only
  on the same day in Dubai, and is asked for again at once. A refusal removes it.

## Consequences

- Signing out or losing the session deletes the copy. A password, role or
  capability change makes the old one unreadable even if it was not deleted, and
  the new one takes only what was read after the change.
- When the server fails for a moment, the last result stays on screen, marked as
  not refreshed, and stays stored.
- The eight hours are enforced when the copy is read. A device that is never
  opened again keeps the encrypted bytes, without a key.
- A change of workforce scope does not change the key: the old names can show
  until the refresh answers, normally within a moment.
- Without a secure context (plain HTTP) or IndexedDB nothing is stored and the
  app behaves as before. It is not offline access: without the server there is
  no key.
- Adding a query to the list is a decision about staff devices, not a tuning step.
