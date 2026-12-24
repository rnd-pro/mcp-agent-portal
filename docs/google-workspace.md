# Google Workspace

The `google-workspace` plugin is the portal's one Google integration. It holds one Google identity per installation (your own OAuth sign-in, or a [service account from vault](#service-account-from-vault)) and reaches Google Sheets, Docs and Drive through Google's official Workspace MCP servers, for two consumers:

- the task queue, which reads and claims tracker rows programmatically (no model in the loop) with the same identity, over the Sheets REST API by default (see [`access`](tracker-queue.md#google-sheets): the MCP daily quota is left to agents);
- agents, which see the servers' tools on the portal's MCP hub as `google_<product>_<tool>` (for example `google_sheets_get_values`).

The plugin is on by default; `"google-workspace": { "enabled": false }` in the settings' `plugins` turns it off.

## Set up

1. Create an OAuth client for your own Google account: open [Personal mode](https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true) in Google Cloud, pick or create a project, keep the client type Desktop app and the "Use this client for an AI-powered agent" box ticked, and download the client JSON. Personal mode needs no consent screen setup or app verification. An existing Desktop client works only if it has the AI-powered agent flag; the Workspace MCP servers refuse other clients.
2. In the portal: Settings > Google Workspace, import the JSON file (or paste the client ID and secret).
3. Click Sign in with Google and approve the access in the browser.

The client secret and the refresh token go to the macOS Keychain (an owner-only `secrets.json` on other systems, or with `PORTAL_SECRET_STORE=file`); the client ID, account and granted scopes live in `google-workspace/` of the backend's state folder (`PORTAL_STATE_DIR`). Nothing goes into the settings file. Delete the downloaded JSON once it is imported.

From a terminal: `node scripts/google-workspace-auth.js status|import <client.json>|authorize|sign-out`, with `PORTAL_STATE_DIR` set to the backend's state folder.

## Service account from vault

Instead of a browser sign-in, the installation can act as a Google service account whose key file is kept encrypted in [rnd-pro/vault](https://github.com/rnd-pro/vault):

```json
"google-workspace": {
  "auth": {
    "type": "service-account",
    "vault": { "project": "<vault project>", "path": "<key file>.json", "command": "vault", "key": "<key location>" }
  }
}
```

- `command`: the vault CLI (default `vault` on PATH; the desktop app does not see a login shell's PATH, so give a full path there). A path ending in `.js` (a checkout's `bin/vault.js`) runs with the portal's Node.js.
- `key`: passed as `vault read --key`; without it the CLI uses `VAULT_KEY` or its saved key location.

The plugin runs `vault read <project> <path>` when it starts and takes the key file from the pipe. The key stays in memory as a parsed private key for the life of the backend; nothing is written to disk, settings or logs. Access tokens come from Google's JWT bearer grant (RS256) for the scopes the permissions need and are minted again before they expire (one hour) or when the permissions change. Settings shows the service account's email and the vault project and path, and a Reconnect action that reads vault again; there is no client to import, no sign-out and no token to expire or revoke.

Share each spreadsheet, document or folder with the service account's email (`client_email`) at the level the permissions need. The Workspace MCP servers also need their APIs (`sheetsmcp`, `docsmcp`, `drivemcp` `.googleapis.com`) enabled in the service account's own Google Cloud project: until then every MCP call answers HTTP 403 ("Sheets MCP API has not been used in project ... or it is disabled") and agents see no Google tools.

Even with the APIs enabled, Google's default policy asks a person to confirm reading or changing a file owned by another account ("external data access"), and a file shared with a service account is always owned by someone else. The servers then hold the call for a form elicitation (JSON-RPC `-32021`), and without a saved answer the call fails with `confirmation_required`.

Google offers saved answers per tool. Observed with a service account: reading tools (`get_values`, `get_spreadsheet`, Docs and Drive reads) offer "always allow for this owner" (every file of that owner the account can open) and "always allow this tool" (every file the account can open); editing tools (`update_spreadsheet`) also offer "always allow for this file". A saved answer belongs to the account for one tool: it applies to every later session, token, client name and both endpoints, also to calls that declare no elicitation support, and Google documents no place to review or revoke it. Removing the account from a file's sharing is the only control, so the account's sharing is what a tool-wide answer reaches.

With a service account, `approvals` names the answers the portal may give, per product and tool:

```json
"google-workspace": {
  "approvals": {
    "sheets": { "get_values": "ALLOW_TOOL_ALWAYS", "get_spreadsheet": "ALLOW_TOOL_ALWAYS", "update_spreadsheet": "ALLOW_RESOURCE_ALWAYS" },
    "drive": { "get_file_metadata": "ALLOW_TOOL_ALWAYS" }
  }
}
```

- `ALLOW_TOOL_ALWAYS`: always this tool; `ALLOW_RESOURCE_ALWAYS`: always this tool on the file of the call (offered for editing tools). "Always for this owner" and one-off answers are not accepted.
- When Google holds a call to a listed tool, the plugin repeats it over the protocol that can answer the prompt (`2026-07-28`, stateless), answers with the listed choice if Google offers it, and records the answer (product, tool, choice, the file for per-file answers, time) in `google-workspace/approvals.json` of the state folder. A tool that is not listed, or a choice Google does not offer, still fails with `confirmation_required`.
- The permissions still decide which tools a consumer may call; an approval only answers Google's prompt for a call they allow.
- Settings shows the listed approvals and how many files got a per-file answer. A personal OAuth sign-in ignores `approvals`: its owner answers Google's prompts.

Loss: when vault cannot decrypt the key (`vault_unavailable`), the file is not a service-account key (`key_invalid`) or Google refuses the key (`key_refused`, a deleted or disabled key), the status reports the reason, the portal page shows the notice with a Reconnect action and the task queue raises one alert. The next token request reads vault again, so the queue recovers by itself once vault works; Reconnect does it at once.

## Permissions

Each consumer has a level per product: `none`, `read` or `write`. Read allows only the tools the server marks read-only (`readOnlyHint`); write allows all of the server's tools. The sign-in asks for the scopes the highest level per product needs (`spreadsheets`, `documents`, `drive`, or their `.readonly` forms), so raising a level asks for a new sign-in. Defaults: the queue may write Sheets; agents may read Sheets, Docs and Drive.

```json
"google-workspace": {
  "permissions": {
    "queue": { "sheets": "write", "docs": "none", "drive": "none" },
    "agents": { "sheets": "read", "docs": "read", "drive": "read" }
  }
}
```

### Agent route scope

`agentScope` narrows the agents' permission per calling route. It is off unless `enabled` is `true`. The hub identifies the caller by its per-task secret: the agent slug it was started as, and the stage and project of its task. Native sub-agents share their parent run's hub connection and act as its route. A caller without a valid secret is an unverified route and never writes.

```json
"agentScope": {
  "enabled": true,
  "deny": { "files": ["<file id>"], "trackerSources": true },
  "allow": { "folders": ["<Team Memory folder id>"], "files": [] },
  "roles": { "<agent slug>": { "write": ["docs"], "allow": { "folders": [] } } },
  "projects": { "<project id>": { "write": [] } },
  "revisionGuard": true
}
```

- `deny`: files no agent route may read or write. With `trackerSources` (the default), these include the spreadsheets of the `tracker-queue` plugin. The queue consumer keeps its own access, so intake and reporting stay with the Portal.
- `allow`: once an allow list applies to a route, a file must be listed or sit under a listed folder. Parents are checked through Drive metadata. Listings and searches drop the files a route may not see.
- Task files: a verified run may also read the Google files its card or its chat's goal links to (title, description, acceptance criteria), whoever wrote the link. Another task of the same role may not, and a linked file in `deny`, a tracker included, stays denied. Consultants, native sub-agents and unverified routes read what `allow` lists, Team Memory included.
- Outside the hub, Agent Pool refuses shell commands that reach Google directly or name a denied file, and starts runs without the profile's Google credentials.
- `roles` and `projects`: a role may write the products listed in its `write`. A project entry narrows that list.
- `revisionGuard`: write tools gain an `expectedRevision` argument. A write without it, or based on an older revision, is refused with the current revision. After an authorized write, the file is read back and the result reports the old and new revisions.

A caller without a valid per-task secret, such as another client on this computer, is unverified. With `enabled` it reads what the common `allow` lists and never writes. With `enabled` set to `false` only the permission levels limit it. The rules below for linked files and working roles do not reach it.

Metadata and download: in every verified run and chat except MAIN, audits and consultations, `google_drive_get_file_metadata` and `google_drive_download_file_content` reach only files linked in the task by a trusted source and the files directly inside a folder linked that way (see below), whatever `allow` lists and also while `enabled` is `false`. `google_drive_list_folder`, a tool of the Portal, lists those files. Links in a chat or its goal have no such source, so all three are refused there. To offer them, add the names with the prefix `mcp__agent-portal__` to `allowed_tools` of the role in the resource group.

Working roles (every stage run except MAIN, audits and consultations, read-only runs included, and the chats that such a run creates) are held tighter:

- Files in `deny`, the task trackers included, stay denied while `enabled` is `false`. The Portal then finds them only by the documented arguments of the tools: the check of [arguments](#arguments-of-google-tools) needs `enabled`.
- With `enabled` and nothing in the lists that apply, every file, search and list is refused.
- With `enabled`, a folder linked in the task counts for reading only as described under [Linked folders](#linked-folders). Folders in `allow` keep reaching everything below them, up to 12 levels.

### Trusted links for metadata and download

Every file that is linked itself can be read. Agents can edit a card, so metadata and download are released only for a link for which the Portal recorded a trusted source at the moment the text was written:

- the owner's page, for links the save adds. A link that an agent wrote before stays unreleased until the owner removes it and adds it again;
- the tracker row, as the Portal reads it. When the row's text changes, the links of the row as it is then count and all earlier ones end, also where the card still holds the link in a field the row leaves empty. To release such a link again, write it into the row;
- the text the owner typed in a chat (its latest 200 links), for a card created by a run that the owner started there. The goal, attached context and queued messages do not count: agents can write a goal and its queue, so a queued message is not proven to be the owner's. A run that another run delegated into the chat gets nothing from it. Messages sent before the Portal recorded them do not count;
- the parent card, for a new child card whose text repeats a link that is released there.

A link that a run, an approved proposal, a chat goal or another local client brings in stays readable, but its metadata and download are not released. The run context says so. Cards written before this record existed are judged by origin: cards of tracker rows and cards created on the owner's page have their links released, and so do their child cards. Edits that agents made to those cards earlier were not recorded, so such a link is still released. Records of the first version, which could take a goal link for the owner's, only narrow what the origin gives; to release a file the owner added to an agent's card then, remove the link and add it again. MAIN, audits and consultations have no such limit.

### Linked folders

A link to a folder (an address with `/folders/`) counts when the Portal recorded its trusted source as above at the moment the text was written. A card that is only judged by its origin releases nothing here, also after an edit; its links to single files keep counting. To release the folder, the owner removes the link and adds it again, or the tracker row brings it with its next change. A folder link that counts releases the files directly inside the folder, for these operations only:

- `google_drive_list_folder` (`folderId`, `pageToken`) lists their id, name, type and size. The Portal builds the query from the folder id; there is no search text. A file search shows a working role nothing of such a folder. Only runs and chats held to their linked files can call this tool; MAIN, audits and consultations have the search.
- Reading (`google_drive_read_file_content`, `google_docs_read_doc`, `google_sheets_get_values`, `google_sheets_get_spreadsheet`), metadata and download take the id of such a file. Any other tool, such as the one for permissions or revisions, is refused. The Portal reads where the file lies again at every call, so a file that was moved out is refused at the next one.

Subfolders and their files, shortcuts and their targets, and files that a document inside links to are not released; a subfolder counts when it is linked itself. A file in `deny` stays denied. When the parents of a file cannot be read, the call is refused (`parents_unreadable`). Working roles get no write from a linked folder, whatever `write` lists: no new or changed file in it, no change of its sharing. A folder that lies under a configured one keeps what the configuration gives, also when the task links to it. A refusal says what would release the file. Audits, consultations, MAIN and the owner's chats read below a linked folder as before.

With a service account, Google may want a confirmation for the listing. The saved answer belongs to Google's `search_files`: `"approvals": { "drive": { "search_files": "ALLOW_TOOL_ALWAYS" } }`.

### Arguments of Google tools

With `enabled`, a call of a working role is refused when it names an argument that the tool's own schema does not have (`unknown_argument`), when the tool gives no schema (`schema_unknown`), and when an argument can name a file or drive that the Portal does not check (`unchecked_file_argument`). Of the official tools the last rule closes `copy_sheet_to_another_spreadsheet` and `get_shared_drive_metadata`.

For every other route (audits, consultations, MAIN, chats, unverified callers) `enabled` refuses only what could carry a denied file past `deny`: an argument outside the tool's schema whose name can stand for a file, such as `file_id`, and a file id that is not one text value. Calls that follow the tool's schema stay as they are, so these routes can still name a destination spreadsheet or a shared drive that `deny` does not check.

### Tools of a run

At every start the Portal derives which connected tools the run can call and stores the result in its task scope: per tool the CLI provider, whether it is callable, and the layer and reason that refuse it. The record only narrows the role's `allowed_tools`. For a working role, the launch list, the run guard, the hub's tool list and the run context follow it, and a refusal names the layer. A role without `allowed_tools` gets no connected tool from Claude Code outside its bypass mode; the record then holds only their number. The card inspector shows the counts and warns about a name in `allowed_tools` that no connected tool has, a listed tool that the stage refuses, and released Google files without the two tools above, or a released folder without the listing. A start uses the tool lists the Portal already has; servers are asked when they connect, report a change or were last asked more than 10 seconds ago. Only a server that has just connected gets up to 250 ms. A server that is down or has not answered is named in the record, the card and the run context, and a listed name is then not called unknown.

### Folders handed over to a card

The owner can hand folders to a card with `readFolders` (absolute paths) when the owner page creates or updates it. Only folders inside the managed artifacts of the card's project are accepted, by their real path, and they are checked again at every start. Card text never adds one. The run may read them. File tools that write there or follow a link out of them are refused, and so are shell commands that name the folder and are not read-only. A shell command that reaches it another way (a relative path, a link, a script) is not recognized, neither for writing nor for following a link. The Portal therefore compares names, sizes and change times (up to 5000 entries per folder) before and after the run, and shows a change as a warning on the card. A folder that cannot be read, holds more entries without a visible change, or does not answer within 5 seconds is shown as not checked. A folder that does not answer when it is handed over is refused, and at the start it is not passed to the run. At most two folders are read at a time, so two that hang hold up the others. It does not undo the change or name its author. Only Claude Code applies such folders; a run on another provider is told that they are ignored and by which layer.

Every run's preparation records whether the route can read the Team Memory documents it used. The check lists the agents' Docs tools and applies the scope, with no model involved.

A Team Memory document export that fails transiently (HTTP 5xx, a refused connection, or no answer within 60 seconds per request) is retried twice, after 1 and 3 seconds. Only then does the run park, and the message names the transient cause. A refused export (for example HTTP 403) is not retried.

### Result documents

A card's result is appended to its result document (ARCHITECTURE.md, Docs result delivery) by the queue consumer, which then needs `docs: "write"`. Only allowed documents take results:

```json
"resultDelivery": {
  "allow": { "files": ["<result document id>"], "folders": ["<results folder id>"] }
}
```

A document that is neither listed nor under a listed folder is refused before the card's run starts, and the card waits for a decision. Without `allow` no document takes a result. `readTool` and `updateTool` name other Docs tools when needed (defaults `read_doc` and `update_doc`).

`endpoint` picks the server flavour: `v1self` (default) for clients that cannot answer approval prompts, or `v1`, which adds the tools that may ask for approval.

## Quota

The Workspace MCP servers allow 5,000 requests per project per product per day on the Standard tier (reset at midnight Pacific time; failed calls count) besides per-minute limits. The plugin counts this installation's requests per product and consumer (`usage.json`), shows them in Settings, and raises a `quota_warning` alert at 80 % and `quota_exhausted` at 100 %. A poller such as the task queue stretches its interval so that it leaves 30 % of the remaining budget to agents; tool lists are cached, so agents listing tools costs no requests after the first. `dailyLimit` overrides the limit for a project with a higher tier.

## Sign-in loss

When Google refuses the refresh token (expired or revoked) or the MCP servers refuse the access token (typically a client without the AI-powered agent flag), the status reports it, the portal page shows a persistent notice with a Re-authorize action, and the task queue raises one alert. A refused client needs a new client from Personal mode.

## Routes

Loopback requests from the portal's own pages only: `GET /api/google-workspace/status`, `POST /api/google-workspace/client` (`{ json }` or `{ clientId, clientSecret }`), `DELETE /api/google-workspace/client`, `POST /api/google-workspace/authorize`, `POST /api/google-workspace/sign-out`, `PUT /api/google-workspace/permissions` (`{ permissions }`, saved to the settings file). With a service account, `authorize` reads vault again and answers once a token is minted (or with the reason it failed), and the client and sign-out routes answer 409.
