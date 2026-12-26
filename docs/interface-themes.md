# Interface themes

An interface theme replaces the layout of the Portal page with its own. It is installed from a local folder, approved
for one exact package digest, and switched on and off in the running Portal. This guide is for the people who write a
theme. The trust section is for the people who approve one.

## Trust

- A theme is loaded only from the gallery folder's `interfaces/` folder, after an explicit
  approval of the exact package digest. A link or a web address is never a source. A theme that is not approved is not
  loaded.
- Approving lets this theme run its code on the Portal page with all of the page rights, including starting agents and
  changing settings. It reviews these exact files and is not a sandbox. Approve only themes from a source you trust.
- Approval is a review gate. Approve only a package you have read in full, from a source you trust. Changing a file
  changes the digest, and a changed package needs a new approval.
- The Portal checks: the manifest contract and version, the theme id against its folder name, the listed files against
  the folder contents (no unlisted entries), file types (no SVG), file count and sizes, the entry and default trees
  being listed, and the digest recorded at approval. It loads only the entry, the listed styles and the default trees.
- The Portal cannot check: what the theme's code does at run time, whether its layout is correct for your data, or
  whether another process of the same user changes the package or the approval record after review.

## Package

A theme is a folder `interfaces/<theme id>/` in the gallery folder, with a manifest named `theme.json`:

```json
{
  "contract": 1,
  "interfaceVersion": 1,
  "id": "sample-layout",
  "name": "Sample layout (test fixture)",
  "version": "1.0.0",
  "entry": "theme.js",
  "files": ["theme.js", "theme.css", "agent-chat.json", "workflow-board.json"],
  "defaultTrees": {
    "agent-chat": "agent-chat.json",
    "workflow-board": "workflow-board.json"
  }
}
```

- `id`: lowercase letters, digits and hyphens, up to 40 characters; it must equal the folder name.
- `name` (up to 80 characters) and `version` (up to 32 characters) are shown in the gallery.
- `files`: every file of the package; `theme.json` itself is implicit and need not be listed. Only `.js`, `.css`, `.json` and the other types
  the Portal serves are accepted; SVG is refused. No more than 64 files, 2 MB per file, 16 MB in total.
- `entry`: a listed `.js` file.
- `defaultTrees`: section name to a listed `.json` layout tree. A section without a tree uses the Portal's fallback
  layout.

The reference example is `test/fixtures/interface-themes/sample-layout`.

## Entry module

```js
export function activate({ root, themeId }) {
  root.setAttribute('data-theme-id', themeId);
}

export function deactivate({ root, themeId }) {
}
```

- `activate` is optional. It runs after the stylesheets and the default trees are mounted into `root`.
- `deactivate` is optional. It runs when the theme is removed, and it must remove everything the theme added to the page
  outside `root`. A throw is reported, and the way back still works.
- The Portal mounts the sections into `root`. Do not reparent or remove the Portal's own parts: the top bar, the project
  tabs, the notice and the way-back control live beside `root` and are not the theme's.
- Do not import `symbiote-ui` or any of its subpaths, and do not import `@symbiotejs/symbiote`, by their bare names. The
  page has an import map, so such an import succeeds without an error, but it loads a second copy of the library whose
  component classes differ from the registered ones. Use the elements already registered on the page. Relative imports
  of the files listed in `files` are allowed. The Portal does not check this; the author and the reviewer must.

## Layout and components

- Build the layout from the existing `pg-workspace` panels and the native layout containers, described by the tree
  files. Use the Portal's components. Do not copy business logic: data, transport, persistence and routing stay in the
  Portal.
- Each theme has its own layout keys. The Portal scopes layout storage per theme, so a theme's layout changes never
  write the keys of the standard interface.
- A section the theme does not list still opens: the Portal uses its fallback layout for it.

## Styles

- Put styles in listed `.css` files. Scope every rule to the theme root or its own elements.
- Use the Portal's tokens (`--sn-*`) for colour, spacing, type and radius. Do not restyle the Portal's notice or the
  way-back control.

## What survives a switch

- The project, the open card, the running work and the stored layouts of the standard interface are kept across a switch
  and a return.
- While the gallery is open, its panel is part of the present layout and is saved with it. A return does not remove it
  and does not reset the layout; the gallery panel may still be open after a return.
- Unsent text in the chat composer is kept across a switch, from the standard interface and from the theme, and for the
  new-chat composer. Leaving the chat section for another section still drops unsent chat text; the standard interface
  does the same.
- Text typed in the standard settings section survives a round trip to another section.
- Text in a search field is not counted: it does not trigger the way-back question.
- The gallery's own search text is cleared when the gallery is reopened.

## Warning before a switch

- Gallery "Use", gallery "Return to standard interface", gallery "Revoke approval" of the theme on the page, and the
  way-back control ask first when a text field of the interface being left holds text that is not saved or sent.
  The notice offers "Switch anyway" (the action runs) and "Stay" (the text and the interface stay, and focus returns to
  the field). In the gallery, "Switch anyway" runs the whole action, so "Revoke approval" of the active theme returns
  the standard interface and then revokes. The real result is shown in the gallery when it is still on the page; when
  the action has taken the gallery away, the result is shown in the Portal notice (for example "Approval for … was
  removed." or the refusal reason), and an open gallery re-reads the Portal state.
- Counted fields: text, password, email, url and tel inputs, textareas and contenteditable areas (the value is never
  shown). Search fields are not counted (`web/common/unsaved-text.js`). The chat composer and the card decision field keep their text in the Portal and are not counted.
- Never asked: Ctrl+Alt+Shift+0, `?interface=standard`, a failed start and every automatic return. The emergency exit
  works at once, unless a theme blocks the page's thread (see "Way back").

## Start, failure and time limit

- A theme is selectable only when the Portal finds it valid and loadable. Loading, mounting and the theme's `activate`
  must finish within 15 seconds (`START_TIMEOUT_MS` in `web/common/interface-theme-start.js`); a theme whose `activate`
  never settles ends in the standard interface with the notice "The theme took too long to start".
- The way-back control is visible from the beginning of a start, before the theme's code is requested, and it stays
  while the theme is on. During a start it returns at once, without the unsaved-text question. A theme can be started
  again as soon as the return is saved, without waiting for the theme's time limit.
- A failure at start (import error, thrown `activate`, timeout, a changed or missing package, an open attempt left by
  a previous page) ends in the standard interface with a message. The message names the reason, and the way-back
  control is hidden.
- An open attempt left by a page reload shows a notice with two buttons. "Return to standard" clears the attempt.
  "Try again" clears it and then starts the selected theme again, with all its checks: a theme that was revoked, changed
  or removed in the meantime is refused with its reason. If the clear is not saved, nothing starts.

## Way back

- The way-back control in the Portal and the shortcut Ctrl+Alt+Shift+0 return to the standard interface while a theme is
  on, and during a start. The way back does not depend on the theme's code.
- A theme whose code blocks the page's thread also blocks the way-back control and the shortcut, because both run on
  that thread. Then use the recovery below.
- In a browser, opening the Portal with `?interface=standard` starts the standard interface without any theme.
- In the desktop app there is no address bar. If a theme blocks the page, quit the app, delete the theme's folder
  `interfaces/<theme id>/` from the gallery folder, and start the app again. The standard interface appears with a
  message.

## Install, approve, change, remove

1. Copy the folder to `interfaces/<theme id>/` in the gallery folder (`theme-gallery/` in the Portal state folder).
2. Open the Theme gallery (Theme menu, "Browse all themes"). The theme appears in the "Installed interface themes"
   section, not among the concepts, with the state "Not approved yet". The "Can I use it?" filter offers "Installed, not
   approved yet" with its count. Its id in the gallery is `interface:<theme id>`.
3. Open the entry. The trust text sits beside the approve button. Approve only after reading the package. The approval
   records the digest that the gallery showed. If the folder changed in between, the Portal refuses it and the list is
   reloaded.
4. "Use <name>" switches the page to the theme without a reload. "Return to standard interface" in the same entry
   returns to the standard interface. The Portal's own way back, Ctrl+Alt+Shift+0, works without the theme.
5. A change to any file changes the digest. The entry then shows "Changed since approval" and the theme cannot start
   until it is approved again.
6. "Revoke approval" removes the approval. The entry returns to "Not approved yet" and "Use" is not offered. If the theme
   is on, the gallery first returns to the standard interface, and that return asks about unsaved text as described
   above. A revoke sent from another client does not switch off a page that already shows the theme; that page keeps its
   loaded code until it is reloaded. After a reload the standard interface is shown with the notice "The selected
   interface theme is not approved on this Portal."

To remove a theme, revoke it and delete its folder. On the desktop app, see "Way back" if the theme blocks the page.

Approving, revoking, starting and ending a theme are a person's actions on the Portal page of this machine. The Portal
refuses them for an agent run, a local tool, the command line and any caller it cannot identify, and records each
request in the caller journal. A program of the same user that forges the page headers and names no agent or tool is
not recognized; see "Who asks for a change" in [SECURITY.md](../SECURITY.md).

## Checklist before delivery

- The manifest validates: `contract`, `interfaceVersion`, `id` equal to the folder name, every file listed, `entry` and
  every default tree listed.
- No SVG, no unlisted files, no code outside the folder.
- No bare imports of `symbiote-ui`, its subpaths or `@symbiotejs/symbiote`; the Portal does not check this.
- `activate` and `deactivate` leave the page as they found it.
- The theme works with the standard data, in both languages, with a section it does not list.
- Switching to the theme and back keeps the project, the open chat and the standard layouts.
