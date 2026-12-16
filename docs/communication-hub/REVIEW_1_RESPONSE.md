# Response to independent review 1a31b2f3

Reviewed checkpoint: d71d853. Verdict CHANGES_REQUESTED is preserved; this is an implementer response, not independent approval.

- Authored metadata accepted only from Hub-shaped legacy events with matching row identity; orchestration payloads cannot override provenance/project. Orchestration actors are reported fields, never authenticated senders.
- Existing WebSocket now supports invalidation-only Hub subscriptions; shared broadcast helper is tested with raw event and permission frames.
- Complete Bearer/Basic headers redacted first; correlation must be a safe identifier.
- Bounded visible-record refresh handles delivery/task state changes without duplicate event insertion.
- Each source walks indexed keysets before application filters; query-plan tests reject temporary sorts.
- Live recovery uses a deadline, tuple ordering and frozen reading windows with an unread badge.

19 Hub tests and Edge smoke pass. Source/production restrictions remain. New Owner multimedia and secure remote requirements are being implemented as subsequent phase commits. Upstream P1 b7786fb2 remains unresolved.
