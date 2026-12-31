# Adding an Entry type

Follow this list whenever a new Entry type is introduced. The Bank account change
(CVT-985) touched every place below.

Agree the form and the type's icon in the root `design/workbench` first
(`AGENTS.md`, "Mandatory UI workflow").

## 1. Add form and type list (required)

A type the member adds by hand must be offered in the type list beside the Add
entry form, in the popup and in the side panel.

- `src/popup/entries/entry-type-picker.tsx`: add the type to `ENTRY_TYPE_CHOICES`
  with its code and label. The object order is the list order. The record is keyed
  by `EntryType`, so a type added to `ManualEntrySaveInput` does not compile until
  it is listed. A code-only type gives no such error: check the list yourself.
- `src/popup/entries/AddEntryForm.tsx`: its fields and its `toSaveInput` branch.
  Reuse `EntryField`, `EntryTextArea` and `FilterSelect`.
- `src/popup/components/EntryIcon.tsx`: its icon, used by the type list, the entry
  list and the details.
- `src/popup/locales/en.json` and `pl.json`: the type name and field labels. The
  name must fit one line of the 190px list.
- `src/popup/entries/AddEntryForm.test.tsx`: extend the test of the offered types
  and the test that saves each type.
- Check all types in the popup (780x580) and the side panel, where the list
  shows icons only and the bar shows the selected name.

A type created only by a website, such as a passkey, stays out of the list. Say so
in the type's documentation.

## 2. Reading and saving

- `src/background/vault/entry-metadata.ts` and `src/popup/vault/entry-type.ts`: the
  type code, and whether the type is generic, releasable and grantable.
- `src/background/vault/protocol2/service.ts`: `ManualEntrySaveInput`, the secret
  builder, `ENTRY_TYPE_CODES` and the delivery policy.
- `src/background/vault/commands.ts`: validation of the save command and fill rules.
- `src/popup/workspace/EntryFields.tsx`: field labels in the details.
- `src/popup/components/VaultFilters.tsx`, `EntryRow.tsx` and `EntryDetail.tsx`: the
  type filter, row actions and detail actions.

## 3. Editing

The pencil in the details opens the same form with the stored values.

- `src/background/vault/entry-edit.ts`: the stored secret to form values
  (`contentInput`) and back (`applyEntryEdit`). A value the form does not show must
  survive an edit; an Entry the form cannot hold answers `edit-in-panel`.
- `src/popup/entries/AddEntryForm.tsx`: initial values from `initialEntry`, and
  `revealable={editing}` on every secret value.
- `src/background/workspace/entry-edit-actions.test.ts`: add the type to the test
  that saves an unchanged Entry.

## 4. Sharing, Agents and capture

- `src/shared/messaging/share-save.ts`, `src/background/vault/shared-copy.ts` and
  `src/popup/capture/ShareSaveCapturePrompt.tsx`: saving a received copy.
- `src/background/workspace/entry-actions.ts`: whether Agents may receive the type.
- `src/background/capture/` and `src/capture-review/App.tsx`: only when the extension
  offers to save the type from a page.
