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

## Device-like responses

A theme that draws a display, a lit key, an indicator, a meter or a knob can use the shared device response. The
project's device-response rule applies to these parts; this section only describes the module.

The host imports the module when the theme starts and passes it to `activate`. The theme never imports it:

```js
export function activate({ root, themeId, device }) {
  let response = device({ root, response: { latch: 150 } });
  // response.part(...) and response.display(...)
}
```

- `device({ root, response })` creates one response. `root` is the theme's root element; the host also sets it, so a
  value passed here is ignored. `response` holds the theme's own values (see below); an unknown name at any level throws,
  and so does a number that is not finite or lies outside its bound.
- `response.part(element, { kind, state, lit, value })` gives a part its state. `kind` is `indicator`, `backlight`, `key`, `knob` or
  `meter`. `state` is one of `available`, `selected`, `running`, `waiting`, `failed`, `paused`, `done`, `disabled`,
  `disconnected`; any other value throws. `lit` is the accepted on/off of a key; for an indicator or a backlight, `lit: false` keeps the lamp dark whatever the state. A
  disabled or disconnected key shows no lamp, also when it was accepted before. `value` is a finite number for
  a knob or a meter, held to 0 to 1; any other value (NaN, Infinity, a string) throws and the call changes nothing, so the
  part keeps its last valid goal. The theme maps its own data to these states.
- `response.display(element, apply, kind)` runs `apply`, which writes the new content, and adds the light of the change.
  `kind` is `lcd` (rows come in from the top while the old ones drain) or `emissive` (new glyphs strike at once and the
  old ones glow after). The new words are in the page as soon as `apply` has run.
- `response.dispose()` is optional for the theme. The host disposes every response after `deactivate`, also when
  `deactivate` throws, when `activate` fails and when the start is cut off by the time limit. A response asked for after
  the removal is refused.
- An emissive display strikes at most once in 360 ms; a change within that pause shows its words at once and its old
  glyphs still fade where they are.
- A theme must not read the text of its display back while a change runs: the old glyphs sit inside the display until
  they fade, so a read gives the new words and the old ones together.
- A key is pressed by the pointer, Enter or Space on the focused key. Its lamp follows `lit`, the accepted state, and
  never the press. A refused action leaves `lit` unchanged, so the lamp stays off.
- Calm motion runs only for `running` and `waiting`. In a hidden page, out of view or with reduced motion nothing is
  drawn: each part shows its true state at once, and a state changed meanwhile is final on return.

### Which kind serves which control

- Lit key with travel and latch: `key`. Pad lamp and lamp on a switch face: `backlight` (driven by `lit`).
- Display light on and off: `backlight`. Small status lamp: `indicator`.
- Slide, lever and fader: `knob` (eases to its value). Jog: `knob`.
- Meter needle: `meter`.
- Continuous ladder fill: `knob`, with `value` as the fill level from 0 to 1, eased to the new value. A ladder of
  separate lamps that switch one by one is not served; a theme needs one `indicator` per lamp for that.
- Stepped run bar: gap by design; a theme uses `running` on an indicator.
- Reel: not in the module.

### Values the theme supplies

Times are milliseconds until a change is 95 % done; a time of 0 changes at once. Any value not given keeps its default.

| Value | Default | Meaning |
|---|---|---|
| `display` | `{ rise: 110, fall: 300, sweep: 70 }` | new rows or glyphs come in; old ones fade; LCD row sweep |
| `lamp` | `{ rise: 140, fall: 300, curve: 1.6 }` | key lamp; a curve above 1 is a filament |
| `indicator` | `{ rise: 40, fall: 90, curve: 1 }` | small indicator lamp |
| `backlight` | `{ rise: 180, fall: 320, curve: 1 }` | display light on and off, driven by `lit` |
| `press` | `{ down: 100, up: 150 }` | key travel |
| `latch` | `170` | key latch |
| `value` | `210` | knob easing to a new value |
| `needle` | `{ time: 420, damping: 0.8 }` | meter needle on a spring; `time` is at least 40 ms and `damping` at least 0.3, and a smaller value throws. The spring diverges only when both are low together: 36 ms at damping 0.5 is stable. A high damping is accepted but the needle settles slowly; there is no upper limit |
| `running`, `waiting` | `{ period: 2800, depth: 0.3 }`, `{ period: 2200, depth: 0.45 }` | calm patterns; `period` is at least 1000 ms and finite, otherwise the theme fails at start |
| `rate` | `15` | pictures per second of a calm pattern |

A lamp turns at most once in 360 ms and always ends in its true state; a sooner change waits, while the sign and the word change at once.
Every number must be finite and not negative; `rate` and each curve must be above 0; a group must be an object with only the names in the table.

The module also writes these times as custom properties on the theme root (`--device-display-rise`, `--device-lamp-rise`,
`--device-lamp-fall`, `--device-indicator-rise`, `--device-indicator-fall`, `--device-backlight-rise`, `--device-backlight-fall`, `--device-press-down`, `--device-press-up`,
`--device-latch`), zero under reduced motion. Two responses on one root share these times: the latest one still living writes them,
disposing it hands them to the one before, and the last disposal removes them. Each part element carries `data-device-part`, `data-device-state` and,
for a key, `data-device-key`, plus `--device-light`, `--device-press`, `--device-latch` and `--device-value` in 0 to 1.
The sample puts the light on its own lamp area (a `::before` in the lamp colour of its theme), not behind the word or in it,
so the word keeps its text colour on the canvas in light and dark. A key states accepted, unavailable and disconnected by sign
and word, and by `aria-pressed` and `aria-disabled`.
The theme's CSS uses them; the sample theme shows how. A remnant of a display is an element with `aria-hidden` and
`data-device-remnant`, and takes no pointer. An element taken off the page loses its registration, its attributes and its
listeners, and a display taken off the page loses its remnants, its animations and its position; the theme calls `part()`
again after it puts the element back. A `part()` call on an element that is not on the page yet writes nothing and keeps no
frame going: the part waits and is registered when the element is placed inside the root or on the page outside it. An element
attached outside the root or inside a shadow root is not seen by the observer, so the next `part()` call registers it. A detached
root draws nothing; its parts show their true state and move again once it is attached. A remnant is a child of its display, placed over the display's own box, so it
moves with the display and does not change the page size. A display keeps one set of remnants of its own; a change of
another display does not end them. A remnant copies the text appearance of the old glyphs (font, size, spacing,
alignment, colour, padding) but no background or border, so it does not cover the new words.

### Sample state-to-response table

The sample theme in the test fixtures drives every part from one state. The rows describe what the module does; the
reduced-motion column is the result for the state under reduced motion.

| State | Part | Response | Sign or word | Reduced motion |
|---|---|---|---|---|
| `available` | indicator | lamp off; a lit lamp goes out in 80 ms | `○ Ready` | off at once |
| `selected` | indicator | lamp rises in 30 ms, then steady | `◆ Selected` | on at once |
| `running` | indicator | lamp on with a calm cycle of 2800 ms, eased in and out over 600 ms | `▶ Running` | on at once; no cycle |
| `waiting` | indicator | lamp on with a calm cycle of 2200 ms, eased in and out over 600 ms | `? Waiting for you` | on at once; no cycle |
| `failed` | indicator | lamp on, steady | `× Failed` | on at once |
| `paused` | indicator | lamp on, steady | `Ⅱ Paused` | on at once |
| `done` | indicator | lamp off; a lit lamp goes out in 80 ms | `✓ Done` | off at once |
| `disabled` | indicator | lamp off; a lit lamp goes out in 80 ms | `– Unavailable` | off at once |
| `disconnected` | indicator | lamp off; a lit lamp goes out in 80 ms | `⌁ Disconnected` | off at once |
| any open state, while pressed | key | travels down in 100 ms and back in 150 ms; the press itself does not change the lamp | the word of the accepted state | pressed and released at once |
| any open state, not accepted | key | lamp off and no ring; when the acceptance is withdrawn, the lamp goes out in 300 ms and the ring in 150 ms | `○ Not accepted` | off, without ring, at once |
| any open state, accepted | key | lamp rises in 140 ms and the ring latches in 150 ms; in `running` and `waiting` the lamp also follows the calm cycle of that state | `✓ Accepted` | on and latched at once; no cycle |
| `disabled` | key | refuses a press; lamp off, a lit lamp goes out in 300 ms; a latched ring stays | `○ Not accepted, unavailable` or `✓ Accepted, unavailable` | off at once; the ring stays |
| `disconnected` | key | refuses a press; lamp off, a lit lamp goes out in 300 ms; a latched ring stays | `○ Not accepted, disconnected` or `✓ Accepted, disconnected` | off at once; the ring stays |
| any, when the state changes | display (LCD) | rows `Status: …` and `Task: …` come in, the old rows drain | the rows | the new rows at once |
| any open state, when the key is accepted | display (emissive) | the counted value strikes at once, the old glyphs glow after | `N done` | the new value at once |
| any, when the value changes | meter | needle on a spring, 420 ms | `Level N %` | the value at once |

The open states of the sample key are `available`, `selected`, `running`, `waiting`, `failed`, `paused` and `done`.

### What the host removes

When the theme is removed, the host disposes the responses and the module removes what it added: the times on the theme
root, the state attributes and custom properties on the parts, the key listeners, the frame loop, the animations of the
displays, the remnants and the positions it set on display elements, and the observers. The way-back control and the
standard interface are unchanged.

## Checklist before delivery

- The manifest validates: `contract`, `interfaceVersion`, `id` equal to the folder name, every file listed, `entry` and
  every default tree listed.
- No SVG, no unlisted files, no code outside the folder.
- No bare imports of `symbiote-ui`, its subpaths or `@symbiotejs/symbiote`; the Portal does not check this.
- `activate` and `deactivate` leave the page as they found it.
- The theme works with the standard data, in both languages, with a section it does not list.
- Switching to the theme and back keeps the project, the open chat and the standard layouts.
- A device-like part uses the shared device response and its values; the theme's state-to-response table matches its
  running parts, also under reduced motion.
