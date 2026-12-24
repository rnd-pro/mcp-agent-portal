# Managed desktop recovery

The managed macOS app uses Runtime Control for activation. Staging a signed release never installs it.
The supervisor keeps one backend for the installation's state directory. A development or explicitly
configured external Portal/Node installation retains its manual startup path and cannot use managed
desktop replacement.

## Release and approval

Provision the Ed25519 public key as
`<state>/runtime-continuity/desktop-updates/trusted-public-key.pem`. The key must be a regular file
owned by the operator and must not be group- or world-writable. Provision it independently of the
candidate. Keep the signing private key with the offline release producer.

The producer signs the exact UTF-8 bytes of `candidate.json` and supplies the detached base64
signature in `candidate.sig`. The ready directory also contains `candidate.zip`, with
`Agent Portal.app` preserved using `/usr/bin/ditto`. The signed manifest records the version, full
commit, supported schema range, macOS architecture, pinned packages, Node version and SHA256,
release notes, and archive length and SHA256. The bundled Portal root contains `release.json`.
An HTTPS directory URL can serve the same three files. Staging verifies the signature and archive
before publishing the staged directory. Activation verifies the archive and extracted tree again.

Only an owner-approved Runtime Control command or MAIN's named `update` right, for which the server
builds the proof (release card, audit and tests of the commit), can start replacement. Its preview binds the digest,
commit, version and current generation. Repeating the same command preserves its result. A refusal,
stale preview or drain deadline leaves the current application responsible for pending work.
The app directory and its parent must allow the operator to rename the bundle. State must live
outside the bundle and the agent ledger must be inside the state directory.

## Switch and recovery

The backend holds intake and requests safe checkpoints. A job that cannot suspend before the
deadline cancels the switch. The desktop supervisor exits before the helper snapshots state.
The helper keeps a copy of Node and its recovery scripts under
`<state>/runtime-continuity/desktop-handovers/<command-id>`, outside both application bundles.
It snapshots state entries and verifies their contents before renaming the previous app to its
recorded sibling path. The generation fence remains monotonic across restoration.

The new desktop starts on the recorded port with intake and external effects held. The helper
requires the expected commit, generation and healthy runtime report before committing. A failed
gate stops the supervisor, restores the snapshot and previous app, and gates the restored runtime.
The previous bundle remains available after a successful switch. Snapshot restoration retains
displaced state in quarantine. Approvals, sessions, queues and journals return with the snapshot.
Trial startup must not perform irreversible effects before the gate. After commit, accepted work
must never be discarded by restoring this snapshot.

After a committed switch or rollback, the owned runtime records one handover notification for MAIN.
The updater owns application and data safety. MAIN and the project orchestrators decide whether
interrupted work should resume after checking current results. Completed operations are not replayed.
The notification remains in MAIN's durable inbox while MAIN is unavailable.

If the helper gives up while it still waits for the desktop to exit (about 30 s), nothing was replaced: the
running backend cancels the handover and accepts work again.

If the backend ends during the drain, nothing was replaced either: the next healthy backend cancels the
handover, also when a person has installed another version in the meantime. It does not while the former
backend may still run, while a helper may still hold `helper.lock`, or when the snapshot, the previous or the
failed app of this handover exists. The log names what keeps the handover open. A version without this check
does not end it: start a newer one with the same state directory.

If the helper is interrupted later, close the desktop and ensure no helper is still running. Read
`<state>/runtime-continuity/desktop-handover.json` for the work directory and phase. From the
copied runtime, invoke the following with the actual absolute paths.

```sh
<work-directory>/node <work-directory>/desktop-helper.js <state-directory> recover
```

Recovery refuses a committed or completed handover. `helper.lock` records the PID, start time and name of its
process. The recovery and the backend remove a lock whose process is proven gone, and name any other with its
path and age. If the end cannot be proven (a lock of an earlier version holds only the PID, or the process
table cannot be read), confirm that no `desktop-helper.js` runs before removing that file. Keep the snapshot,
quarantines and both bundles until recovery and the health gate finish. An incomplete snapshot
cannot be used to restore state. If recovery reports conflicting or damaged artifacts, preserve them
for operator review. Never restore an old snapshot over a committed installation.
