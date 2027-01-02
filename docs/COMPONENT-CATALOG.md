# Popup component catalog

Read this map before changing popup UI, then `POPUP-DESIGN.md`, the chosen source
and one current consumer. Paths below are relative to `src/popup/`. Props belong
to those TypeScript modules; this inventory does not define a second API.
The root `design/workbench/COMPONENTS.md` routes the offline mockup workflow.

## Existing controls and composition

| Need | Source | Reuse boundary |
|---|---|---|
| App and preferences | `App.tsx`, `preferences.tsx` | Mount the real app/providers in previews; replace transports only. |
| Workspace, tabs and footer | `screens/UnlockedScreen.tsx`, `components/Header.tsx`, `components/ScrollableTabs.tsx` | Preserve original shell and exported `UnlockedFooter`; no copied shell JSX. |
| Action | `components/Button.tsx` | `accent` red; `contrast` neutral outlined Login; `positive` green text; `danger` red text; `subtle` and `ghost`. Supports `loading`, `disabled`, `block`. Do not translate web variant names blindly. |
| Labelled field | `components/FormInput.tsx` | Label, error and input attributes. Reuse the actual form's secret reveal controls. |
| Search | `components/SearchBar.tsx` | Existing global search, not a new raw input. |
| Filter / policy choice | `components/FilterSelect.tsx` | Existing custom menu; choose single/multiple semantics from its props and consumer. Multi-select stays open on selection. `trigger` replaces the button content with a clickable chip; the menu then opens leftwards. `searchLabel` pins a search field above the options; `summary` replaces the trigger text. |
| Entry list filters | `components/VaultFilters.tsx` | Vault select and Entry type icon on one line, in the Inbox `grant-list-controls` row. |
| Entry choice | `components/EntryAutocomplete.tsx` | Existing resource selection. `showIcon` shows the selected item's mark in the field; `logo`/`logoMono` show a provider mark for items without an icon; `onCustomValue` accepts free text (sign-in account); `plain` items have no icon. |
| Capture review | `capture/CaptureReview.tsx` | Notice/review/saved shell for capture. Alternative destinations ("Add to", "Change entry", "Create a new entry/card", "Edit entry") go in `menuActions` above the site mute in the Dismiss arrow menu; never as extra fields or buttons in the review. The saved stage has no heading: the vault leads the card detail, "Saved"/"Updated" takes the Dismiss half with an arrow menu "Go to entry", and in the capture frame a 6 s countdown under the logo strip closes it (paused on hover or an open menu). A failed save uses the `failed` stage: the same card, one plain sentence saying why nothing was saved, and "Not saved" in the Dismiss half beside Done, without a countdown. On-page save notices: while locked the subtitle says how to continue (unlock, or open Palladin from the toolbar when the popup cannot open); a failed review open replaces the subtitle with a red, briefly animated error and the primary button becomes Try again. |
| Inline autofill menu | `content/isolated/inline-autofill.ts` | In-page suggestions under a login field. Header matches the in-page notifications (gradient, brand grain, close button); each row shows the name and "vault · account" on one line with a bordered arrow for fill-and-log-in, which turns into a spinner while working. The list closes itself after a 12 s countdown under the header, paused on hover or focus. Loading shows one placeholder row; the panel then grows to the list with a height animation and a row fade-in. After the user closes it with ×, focusing a field on that page no longer opens it until reload; the shield still does. Locked and signed out are never shown at the field on their own: the centered sign-in toast is their only passive notice (once per browser launch, then at most every 8 hours across tabs), and the menu shows them only after the shield is clicked. Locked, signed out, blocked, failed fill and missing sign-in button use one row like a suggestion: bordered icon, short title, one detail line and, for locked/signed out, a bordered Unlock / Sign in button; every settled message has the same countdown. "Password updated" uses the same row with a Fill button, which is the same explicit choice as picking the Entry. |
| Inline generator offer | `content/isolated/generator-suggestion.ts` | One line "Use strong password: value" with regenerate; footer is the split Dismiss (arrow menu holds Password options) plus Use password. No close button; Escape and Dismiss close it, and after that only the shield reopens it on that page until reload. The popup has no separate "password change detected" banner: the Generator tab fills the detected form directly. While Palladin is locked it shows one row (bordered lock icon, Locked, Unlock) instead of an error; Unlock opens the toolbar popup like the autofill menu. |
| Refresh / copy | `components/RefreshButton.tsx`, `components/CopyButton.tsx` | Preserve pending/clipboard behavior. |
| Entity identity | `components/EntryIcon.tsx`, `components/AgentIcon.tsx`, `components/EntryGlyph.tsx` | Use the public asset resolver and glyph fallback; no arbitrary remote image URLs. |
| Agent avatar | `components/AgentIcon.tsx` | Same precedence and colours as web and mobile: uploaded `public-asset:` image (neutral border) → glyph in `iconColor` or its default glyph colour → initials, then robot, tinted from `agentId` (shared palette and code-unit sum). Neutral `.grant-avatar` background with a 1.5px border in the glyph/initials colour. |
| Icon selection | `components/EntryIconPicker.tsx` | Existing glyph/catalog picker and supported presentation colors. |
| Public asset loading | `components/PublicAssetImages.tsx` | Shared image resolution; reuse through the existing identity components. |
| TOTP badge | `components/TotpBadge.tsx` | Existing TOTP affordance; keep secret handling in its owner. |
| UI glyph | `components/PopupIcon.tsx` | Central glyph map; no remote icon fonts. |
| Entry list and row | `components/EntryList.tsx`, `components/EntryRow.tsx` | Existing selection, truncation and icon geometry. |
| Delete Entry | `components/DeleteEntryAction.tsx` | Last `detail-navigation` row with its inline confirmation; shared by every Entry detail. |
| MCP server | `mcp/McpServerRow.tsx`, `mcp/McpServerDetail.tsx`, `mcp/McpToolBrowser.tsx` | List row (host as subtitle, `dns` glyph without a service icon), details with the two settings, and the Tools view with search, access filter and the classification chip. Chip colours: `data-access` and `data-change` on `.grant-status`. Never pass an MCP server to the generic fields, sharing or per-field grant components. |
| Supplied text | `mcp/SuppliedText.tsx` | Text an Agent or a server chose (server and tool names, descriptions, account labels): `SuppliedText` isolates it in `<bdi>` without direction controls; `plainText` for places that take a string. |
| MCP dialogs | `mcp/McpEditDialog.tsx`, `mcp/McpDialog.tsx`, `mcp/McpChangeDialog.tsx`, `components/DangerNotice.tsx` | `McpChangeDialog` shows the old and the new value of a connection and asks before it changes; put the consequence in a `DangerNotice` above the actions. `useMcpReconnect` follows a sign-in of the worker. `useMcpHandover` shows what the web panel handed over. |
| MCP access scope | `mcp/McpGrantScopeForm.tsx` | In the detail of an active MCP access: the scope as a `FilterSelect` and, for Selected tools, one checkbox per tool. It reads the stored scope from the worker and saves only a changed, non-empty one. |
| Add MCP server | `mcp/McpAddForm.tsx`, `mcp/useMcpHostIcon.ts`, `mcp/access.ts` | Shows the view of a flow the worker holds (`McpAddView`) and reads it again while work runs, because the permission prompt and the sign-in window close the popup. Call `requestMcpAccess` from the click itself, before any `await`. |
| Entry detail / fields | `components/EntryDetail.tsx`, `workspace/EntryFields.tsx`, `workspace/EntryTotpField.tsx` | Original identity/data/navigation cards; do not fork a read-only form. |
| Scoped navigation | `components/EntryScopeHeader.tsx` | `ScopeHeader` (icon, name, Back) and its Entry form `EntryScopeHeader`; Inbox narrowed to one Agent from Logs uses `ScopeHeader` with the Agent icon. |
| Relative dates | `components/RelativeTime.tsx` | Localized relative value and exact timestamp title. |
| Settings group | `components/SettingsSection.tsx`, `screens/SettingsScreen.tsx` | Reuse section and existing settings rows. `screens/AccountSettings.tsx` (signed-in only) holds "Remove account from this browser" with an inline Cancel / Remove confirmation. |
| Loading | `components/ListSkeleton.tsx`, `components/LoadingSkeleton.tsx`, `components/Spinner.tsx` | Choose the existing state for the affected surface. |
| Error | `workspace/WorkspaceError.tsx` | Existing workspace error treatment. |
| Inbox / grant approval | `workspace/GrantsPanel.tsx` | Reuse policy form, duration controls and decision actions; they are not separate exported design controls. No field selection: approvals always send every grantable field. |
| Delivery channels | `workspace/GrantMethodsSelect.tsx` | Multi-select of delivery channels (extension, Script, Hermes, Playwright, Direct) with descriptions, a "requested" chip, "All" = requested channels, and `allowed` disabling channels the approver may not choose. Opens upwards when there is room above; arrow/Home/End/Escape keys. |
| Warning zone | `components/WarningZone.tsx` | DangerZone layout in the warning colour for a risky choice the user may still make (Direct delivery). |
| Danger zone | `components/DangerZone.tsx` | Red "Danger Zone" label and one sentence for any risk in a form or dialog, directly beside the exposed value or directly above the action buttons. |
| Inbox decision bar | `components/PinnedActions.tsx` | Deny/Approve pinned to the bottom of a scrolling Inbox detail (`pinned-detail`): secondary left, primary right at 1:2, or one full-width action (`single`). A trashed submission's Restore is `secondary` (surface + border), never `subtle`. |
| Agent / Entry name | `components/NameLink.tsx` | The name in an Inbox detail opens the Agent's access list or the Entry. Pass `onOpen` only for a directory-known Agent or a loaded Entry; hover changes the colour only. |
| Agent submission review | `workspace/SubmissionDetail.tsx` | Pending submissions sit above grant requests in the Inbox; approved and denied ones join the grants by decision date and show who decided and when. An approved one opens without its ciphertext, which no longer exists. Values are verified and decrypted in the worker; concealed values are fetched only on reveal or copy. |
| Sharing | `workspace/SharingOverview.tsx`, `workspace/SharingPanel.tsx` | Overview/detail and Entry-context creation respectively. |
| Logs / recent activity | `workspace/AuditPanel.tsx` | Full list and `preview` mode use the same rows; pass existing scope/target and navigation callbacks. Agent, Entry and Vault chips become `.audit-chip-link` buttons when `onOpenAgent`/`onOpenEntry`/`onOpenVault` are given; only directory-known Agents and loaded Vaults link. |
| Share save window | `capture/ShareSaveCapturePrompt.tsx` | `CaptureReview` in the capture frame for a received Entry: one-line title per type (`source={null}` omits the source line), account or type label as detail, Vault choice, Cancel and Save; no countdown, a failed save keeps the review for a retry. |
| Create and edit Entry | `entries/AddEntryForm.tsx` | One form for both. An edit gets `initialEntry` without `captureFormId`: the bar shows the fixed type instead of the list, and secret values stay hidden until revealed. `EntryEditError` names why an Entry did not open or save. `EntryCreateHeader` ("Back" and "Add entry") takes the place of the tabs; fields and footer stay pinned as before. The secondary action uses `secondary`, never `subtle`. In capture, `compact` shows the essential fields (password; card holder, `MM/YYYY` expiry and CVC; API key value; bank account name and IBAN) and a `slot` (Vault choice) beside the Dismiss-styled "More" button, which reveals the remaining fields with the review expansion motion. `usernameOptions` renders the sign-up identity choice as one dropdown. |
| Entry type list | `entries/entry-type-picker.tsx` | `EntryTypeRail` beside the Add entry form: icon and name in the popup, icons only up to 600px with the selected name in the bar. Every manually added type is listed; see `ADDING-ENTRY-TYPE.md`. |
| Generator | `generator/GeneratorPanel.tsx` | Existing password generator. |

## CSS-owned patterns

Status chips, identity cards, checkbox rows and warning/destructive sections are
currently composed inside their owning screens. They are not exported `Chip`,
`Zone` or web `DangerZone` components. Reuse the existing composition and CSS;
if another consumer needs an extraction, agree the missing pattern first and
share one implementation between product and mockup.

Read the styles in load order: `popup.css`, `redesign.css`, with `viewport.css`
for native sizing. Later overrides matter: do not copy an early base token or
selector and assume it is the rendered design. Use `--cv-*` variables and existing
classes; `POPUP-DESIGN.md` records selection, spacing and action semantics.
Web and extension have separate component APIs; the workbench reuses each
product's own modules, not a shared cross-product component package.

When a control is added, renamed or removed, update this catalog and the root
workbench map in the same task. Never mark a mockup-only control as production-ready.
