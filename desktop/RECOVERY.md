# Managed desktop recovery

The managed macOS app uses Runtime Control for activation. Staging a signed release never installs it.
The supervisor keeps one backend for the installation's state directory. A development or explicitly
configured external Portal/Node installation retains its manual startup path and cannot use managed
desktop replacement.

## Release and approval

Provision the Ed25519 public key as
`<state>/runtime-continuity/desktop-updates/trusted-public-key.pem`. The key must be a regular file
owned by the operator and must not be group- or world-writable. Provision it independently of the
candidate.

The signer signs the exact UTF-8 bytes of `candidate.json` and supplies the detached base64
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
A handover that replaced nothing removes its copy of the new app. When a backend ended while it made the copy, the
next one removes it. Copies of another installation in the same folder, and the installed and previous app, stay.
The app directory and its parent must allow the operator to rename the bundle. State must live
outside the bundle and the agent ledger must be inside the state directory.

## Signing key

The private key is one file on the Mac that signs, never in Git, on GitHub, in the state directory or in an
argument, variable, log or message:
`~/Library/Application Support/portal-development-signing/ed25519.pem`. Its folder has mode 0700 and the file
0600, both belong to the user of the app, neither has an access list entry that allows more (`ls -lde` shows them,
`chmod -N` removes them), and no part of the path is a link. The file must not be in a Git checkout,
the projects folder or the state directory. A signer process of its own reads it, without any environment
variable; when one of these rules is broken it signs nothing and names the rule. The server gives it the SHA-256 of
the manifest it checked, and it signs no other one.
Another program that runs as the same user can read the file: keep the account and its backups protected.

Create the pair once. The command prints the public half only and never replaces an existing key.

```sh
node desktop/scripts/create-signing-key.mjs
tmutil addexclusion "$HOME/Library/Application Support/portal-development-signing"
```

Save the printed public key as the `trusted-public-key.pem` named above (mode 0600) and set it as
`DEVELOPMENT_ED25519_PUBLIC_KEY` in the `development-publication` environment. Compare both with the printed
fingerprint. There is no backup of the private key: replace a lost one.

To replace the key, wait until no publication is open, move the old file away, create a new pair, and set the new
public key in both places. Then delete the old file. Releases signed with the old key can no longer be staged;
the installed app keeps running.

To revoke the key, for example after a leak:

1. Remove `trusted-public-key.pem`. The app then accepts no update, and automatic publication is off.
2. Remove `DEVELOPMENT_ED25519_PUBLIC_KEY`. The publication workflow then refuses every signature.
3. Delete the private key file, and check the Development releases for one that nobody asked for.
4. Create a new pair when updates are wanted again.

## Automatic publication

An ordinary `update` needs a matching signed candidate. It never starts a publication.
For an authorized Development prerelease, MAIN can set `publishIfMissing: true` at preview.
If the audited commit is already offered, both paths use that candidate without checking the
signing key. Otherwise the explicit publication preview lists the public actions and binds
them to the one-use preview ID. Applying the preview cannot change the choice.

Publication requires a managed app and a signing key matching the trusted public key and the key
on GitHub. The commit must be on the default branch, audited and tested, and its root package
version must be higher than the installed one and every Development tag or release.

The backend uses the operator's signed-in `gh` with a fixed list of calls: two environment variables, a
fast-forward of `release/development`, a new attempt of a failed build, the download of the unsigned build and one
start of the publication workflow. That workflow makes the prerelease. No call can make a normal release.

`<state>/runtime-continuity/development-publication.json` holds the request and its phase: `review`, `building`,
`signing`, `publishing`, `verifying`, `installing`, then `handed_over` or `failed` with a reason. MAIN gets one
result. The file counts only as what MAIN applied: commit, version, key and proof must equal the history entry of the
right. The proof is read again before each step that changes something, and directly before the signature. A restarted backend goes on in the same phase.
A phase that takes too long ends the request, also when a run on GitHub waits for a reviewer.

After `failed`, nothing was installed. Correct the named cause and ask again:

- `build_failed`: a new request for the same commit starts the failed build again once. If the commit itself is the
  cause, correct it in a new commit with a higher version.
- `build_not_started`: the build was to start again, but no new attempt appeared. Look at the run on GitHub and ask again.
- `artifact_missing`, `artifact_digest`, `artifact_invalid`, `payload_hash` or a `manifest_` code: the successful build
  is not usable, and it is not built again. Inspect the run, then raise the version in a new commit.
- `request_changed`: the stored record is not what MAIN applied. Find out what changed the file before the next request.
- `publish_not_started`: the backend ended around the start of the workflow. Nothing is started twice; the next
  request takes over a run that appeared later.
- `publish_failed` or `release_differs`: inspect the run and a tag, draft or release it left. A version with a tag or
  draft is used up: raise it in a new commit.
- `branch_rules` or `not_fast_forward`: `release/development` did not move. Correct its rules or its history by hand.
- `github_denied` or `github_refused`: GitHub refused a step, and the reason repeats its message. Often the `gh` sign-in
  lacks a permission. A failed build can also be too old to run again: GitHub allows that up to 30 days after the
  first run and at most 50 times
  ([Re-running workflows and jobs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)).
  Past these limits only a new commit with a higher version helps.

When the record cannot be read, only its own result is missing: other results still arrive, and a new request is
refused with `publication_unreadable`. Check on GitHub that no publication runs, then move the file away.

To stop an open request, remove `trusted-public-key.pem` before the signature. A publication workflow that has
started is cancelled on GitHub.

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
