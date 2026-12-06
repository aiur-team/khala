# Invitation admission

`createAdmissionService` implements the KHA-105 `AdmissionPort` against injected
identity, control-store, channel-authority, and membership/history ports. The module
does not choose a messaging substrate.

The creator selects one versioned policy on each `share` call:

- `link` + `none` (the default): an authenticated holder may join, without prior history.
- `named_email` + `none`: only the authenticated account with that verified email may join.
- `link` + `full`: an authenticated holder may join and receive prior history.

Every link expires. A new link lives 24 hours unless the creator passes `lifetimeMs`
(`share` input, or the personal-link request); the server refuses a lifetime over
7 days, zero or negative with a 400 `invalid_lifetime`. A retried share keeps the
expiry it first recorded.

The stored invite contains the policy, but never the raw bearer reference or named
email. Purpose-separated keyed digests protect lookup and comparison values. The
service constructs the canonical `/join/<inviteRef>` URL from an explicitly
allowlisted application origin.

`personalLink(roomId)` derives a purpose-separated share operation for the
authenticated human and room. A stored generation keeps the URL stable across
retries and rotates it atomically after expiry or revocation. Without `lifetimeMs`
an unexpired link is reused with its own expiry; with it, a new link is minted and
the previous link stays valid until its own expiry. It still checks
current membership. The invite's `creatorOwnerId` names the authenticated link
issuer and agent sponsor. It may be a joined member B while A remains the Matrix
room creator. The channel-link resolver compares this issuer with a trusted
native sponsor before an agent request can reach the channel-access journal.

Admission is linearized against revocation with a ControlStore CAS, then journaled
by operation ID and bound to the principal, device, invite revision, and policy
revision. Provider calls receive that same operation ID. An ambiguous provider
response is read back before returning; a committed membership is never “rolled
back” by deleting local state. Full-history admission remains `outcome_unknown`
until the injected gateway proves history disclosure is ready.

Component tests use injected doubles and prove only this orchestration. Live
membership and key-disclosure behavior belongs to the substrate integration owner.
