# Theme gallery

The theme gallery (panel `pg-theme-gallery-panel`) lists looks and switches between the ones the Portal can apply. The way in is the gallery block at the top of the Theme menu, above the menu's own controls. It shows one thumbnail per built-in look, with the look in use marked, and a "Browse all themes" control. A thumbnail opens the gallery with that look's detail selected and does not switch the look by itself; the browse control opens the overview. The thumbnails follow the colour mode in use. The gallery takes the request whether it is already open or opened by it, and an unknown entry opens the overview. From the keyboard the block is reached by Tab from the Theme trigger. The Theme menu and the theme editor are otherwise unchanged.

The second way in is Settings, Appearance: a card titled "Theme gallery" above the interface language card shows the look in use and an "Open theme gallery" button. The button uses the same document click handler as the Theme menu (`[data-theme-gallery-open]` in `web/app.js`), so there is one opening path. The card reads the cascade theme widget's state and listens to its change event; it keeps no store. It names only the built-in looks: an internal look in use appears under its variant id. Without a theme pack the card gives no hint of further themes.

## Built-in looks

The Portal ships three usable looks: Default, Modern and Classic, each in dark and light. They are records in `web/common/theme-catalog.js`. Only a built-in record with `state: 'available'` and a known `apply.type` can be switched to. Switching goes through the Portal's own cascade theme widget (`agentPortal.theme`); the gallery keeps no theme store of its own.

"Go back" restores the complete state from before the last switch, including adjusted colours. That state is kept in memory on the page, so it is gone after a reload; the applied look itself stays.

## Interface themes

Interface themes (whole-page layouts, see `docs/interface-themes.md`) appear in the "Interface themes" family. Their
entries come from the Portal's own status of the packs in the gallery folder (`GET /api/interface-themes`), not from
the text of the folder records. A folder record of kind interface without an installed pack is a concept: it is only
shown, never damaged or not approved. Only an installed pack has an approval state. An entry can be used only while its
pack is "available": approved, valid and unchanged since approval. Any other state (not approved, changed, missing,
damaged) shows that state and its reason, with no
use action. Such an installed entry that is not approved appears in its own section, "Installed interface themes",
with a note that it needs review and approval. It is counted under the "Installed, not approved yet" option of "Can
I use it?" and never among the concepts. Its card shows the state word; the detail view shows the Portal's reason
for a changed, missing or damaged pack as a sentence. A pack id never replaces or takes over a built-in or folder entry, because the entry id carries the
`interface:` prefix.

An invalid pack is listed with its state (for example "Package damaged or invalid") and no use action; its id is shown in the entry.

Switching to an interface theme is asynchronous and does not use the cascade theme widget, so the look "Go back" and
the remembered look are not affected by it. "Return to standard interface" is shown in the entry while that theme is on.
If text typed in the interface being left has not been saved or sent, "Use", "Return to standard interface", "Revoke
approval" of the theme on the page and the way-back control ask first. "Switch anyway" carries on and the whole action
runs (a revoke also returns and revokes); "Stay" keeps the text and the interface and changes nothing. The emergency shortcut Ctrl+Alt+Shift+0 never asks. See `interface-themes.md`, "Warning before a switch".

## Optional looks folder

A local folder can add entries and related ideas without a code change:

```text
<portal state directory>/theme-gallery/
  catalog.json
  <picture files named in catalog.json>
```

The state directory is `PORTAL_STATE_DIR` when set, otherwise `~/.agent-portal`. The folder is read by the local backend only. It is never read in demo mode, and a missing folder shows nothing extra. The repository, its build output and the public demo do not contain any entry of this folder.

### `catalog.json` format (contract 1)

```json
{
  "contract": 1,
  "families": [
    { "id": "sample-family", "name": "Sample family", "description": "An invented example family.", "task": null }
  ],
  "entries": [
    {
      "contract": 1,
      "id": "sample-look",
      "family": "sample-family",
      "name": "Sample look",
      "description": "An invented example look.",
      "kind": "skin",
      "colourModes": null,
      "tone": "light",
      "options": [
        { "id": "sample-option", "label": "Sample option", "values": ["First value", "Second value"] }
      ],
      "thumbnail": { "src": "sample-look.webp", "alt": "Sample look picture" },
      "pictures": [],
      "preview": "https://example.invalid/preview/"
    }
  ],
  "ideas": []
}
```

Rules:

- `id` values use lowercase letters, digits and hyphens, starting with a letter, 2 to 48 characters. Ids are unique; an id that a built-in record uses is skipped.
- `family` names a family in `families`; an entry with an unknown family is shown under "Other".
- `kind` is `skin` or `interface`. `colourModes` is `["dark"]`, `["light"]`, `["dark", "light"]` or `null`.
- `tone` is `"dark"` or `"light"` and states the tone of the picture; the Light and Dark filters use it. An entry with a picture for a colour mode also matches that filter. Absent or other values mean no tone.
- `options` lists items `{ "id", "label", "values" }` shown in the detail column. Only the first 6 items are read. A `label` is up to 60 characters; `values` keeps at most the first 12 strings, and strings over 40 characters are dropped. An item without a label or without a usable value is dropped.
- Limits enforced by `src/node/server/theme-gallery-catalog.js`: `name` up to 60 characters, `description` up to 240 characters, `catalog.json` up to 512 KB, a picture up to 4 MB. Text over its limit is not cut: the record is invalid and skipped with the notice. A manifest over 512 KB is treated as unreadable.
- Pictures are `.webp`, `.png` or `.jpg` files directly in the folder, up to 4 MB, whose bytes match the extension. Paths, links out of the folder and symbolic links are refused.
- `preview` must be an `https` link or absent.
- The server always gives folder entries the state `concept` and never accepts an apply field. Only the Portal can make a look usable. Invalid records are skipped and counted in a notice on the gallery; an entry with a missing or refused thumbnail stays listed without a picture and is not counted. A manifest that cannot be read leaves the built-in looks and shows one notice.

Pictures are served by `GET /api/theme-gallery/picture?entry=<id>&index=<n>`, where index 0 is the thumbnail and 1 and up are the listed pictures. The client never sends a file path.

Keyboard: Escape closes one level at a time (compare, detail, family, then filters) and stops at the overview. The gallery is closed with the close button in the panel header, by mouse or keyboard. A folder entry may name the built-in family id `portal`; it is then shown in that family as a concept. A folder family cannot reuse a built-in family id, and it is skipped.
