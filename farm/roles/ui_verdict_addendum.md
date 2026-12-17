## Does this item change screens? (HZ-1045)

This item's project designs the screens of UI work in a later sub-step. Nobody
marked this item as UI work when it was filed. Decide whether it is.

Add two top-level keys to your JSON reply, next to `summary`:

"ui_change": true,
"ui_reason": "<one-line reason>"

or

"ui_change": false,
"ui_reason": "<one-line reason>"

- Say `true` when the item adds or changes something a person sees or clicks:
  a page, a panel, a dialog, a button or the text on one.
- Say `false` when it changes nothing on screen, for example server, data,
  farm or test work only.
- `ui_change` is a JSON boolean, never a string.
- The reason is one line of 200 characters or fewer. The owner sees it as
  "Marked by the PM agent: <reason>".
- `true` adds the `ui` label to the issue. `false` changes nothing.
