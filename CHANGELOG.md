# Changelog

## Production 1.3.1 / pre-prod 1.2.32: moved to BlueOne

- ProofSet now lives in [TriggerMail/BlueOne](https://github.com/TriggerMail/BlueOne/tree/main/tools/proofset) and installs from the BlueOne Pages site as a loader + SHA-256-pinned bundle: <https://triggermail.github.io/BlueOne/tools/proofset/installation/>.
- This repo's install files now point their update URLs to that site, so existing installs move over on their next Tampermonkey update. No change to what ProofSet does or how it looks.

## Production 1.3.0 (= pre-prod 1.2.31): designs at a glance

- **Design badges:** every distinct email in the sample gets a letter and colour ("(A) 5 proofs"). Two proofs are the same design when the customer sees the same text and images; link destinations, tracking codes and email addresses are ignored. A is the design with the most proofs.
- **Design tooltips** compare each design with Design A in plain words ("Some text differs", "Some images differ"; an image counts as different only when the picture differs, not just the file name) and say when only the email address changes between proofs.
- **Proofs ordered by design** (A, then B, C, ...), with a short glide-and-sparkle animation as they sort once rendering finishes. A **Design** dropdown on the right shows a single design. Hovering a card outlines every proof of the same design.
- **Audience size** in the top line ("your ~1.2M customers in <segment>").
- **Desktop layout in the grid:** proofs render at the template's desktop width and scale to fit, so responsive templates no longer show their mobile layout.
- **Loading:** cards rotate "Filling in their details…", "Personalizing their email…", "Almost ready…"; the previous proofs' details are cleared while a new segment loads; smaller spinner, larger message.

## Pre-prod 1.2.31

- Slower sorting animation: each card glides for 1.6 s (was 0.9 s), cards start 90 ms apart (was 45 ms), and the sparkles last a little longer.

## Pre-prod 1.2.30

- Hovering a card no longer dims proofs of other designs (they are already ordered by design). The 1px outline on every proof of the hovered design stays.

## Pre-prod 1.2.29

- Cards waiting for IO now rotate "Filling in their details…", "Personalizing their email…", "Almost ready…" (every 1.8 s) instead of "Rendering…". One timer for all cards, stopped once every card has rendered.

## Pre-prod 1.2.28

- Sorting animation: once the proofs finish rendering (and after "Load more proofs"), cards glide from where they rendered to their place in design order. Moving cards lift, tilt slightly and glow in their design colour, then land with a few sparkles. Uses the Web Animations API (no extra calls, nothing kept running afterwards) and is skipped when the viewer's system asks for reduced motion. Changing the Design dropdown does not animate.

## Pre-prod 1.2.27

- Removed the "All proofs | Group by design" switch and the grouped view (section headings, "+N more" stacks). Proofs are already ordered by design (A first, then B, C, ...), so one view is enough.
- The **Design** dropdown now sits on the right of the header in that single view, shown whenever the sample has more than one design, to show just one design.

## Pre-prod 1.2.26

- Design tooltips no longer say "Same text and images across these N proofs"; when only the email address changes between a design's proofs they say "Only the email address changes between these proofs."
- Proofs are always ordered by design: Design A first, then B, C, ... in both "All proofs" and "Group by design" (single-proof designs included). Failed proofs come last.

## Pre-prod 1.2.25

- Hover highlight on proof cards is a 1px border (was 3px).
- Proofs open in "All proofs". The design filter shows only in "Group by design", right aligned, always as a dropdown ("All designs", "Design A (5 proofs)", ...). Switching back to "All proofs" clears the filter.
- While new proofs load, the previous proofs' summary line, view switch and design filter are hidden.
- Loading screen: smaller spinner and status text, larger rotating message.

## Pre-prod 1.2.24

- Simpler design tooltips (design badge, group heading and design chips), one idea per line, for example:
  - "Design A · 5 of 8 proofs / Same text and images across these 5 proofs; only the email address changes."
  - "Design B · 2 of 8 proofs / Some text differs from Design A."
- Every design is compared with Design A: "Some text differs", "Some images differ" or "Some text and images differ". Images count as different only when the picture differs: two files with different names but the same picture (such as a partner logo saved under each partner's code) count as the same. When that is the only difference, the tooltip says "Looks the same as Design A; only an image file name differs."
- Removed "Hover the card to see them", "email addresses, links and tracking codes ignored", "Email differs" and "N image variants" from the tooltips.

## Pre-prod 1.2.23

- "Email differs" (and "N image variants") no longer appear as text on the cards or in the grouped view; they are only in the tooltip of the design label (e.g. hovering "A 5 proofs") and of the design chips.

## Pre-prod 1.2.22

- Design grouping compares only what changes the look: **visible text** and **images**. Link destinations are no longer compared, because personal links (tracking, unsubscribe, view in browser) differ for every customer and made every proof unique. **Email addresses** in the text are recognised and treated as one placeholder, so "sent to a@x.com" and "sent to b@y.com" count as the same design, with a small **Email differs** note under that design. Image query strings and tracking pixels are still ignored; when a design's image URLs differ only in tracking codes the note adds "N image variants" (e.g. "Email differs · 2 image variants").

## Pre-prod 1.2.21

- Fix: proofs in the grid (and Desktop view in the popup / proof page) could show a template's **mobile** layout. Cards rendered every email at 600px, and many templates switch to their mobile layout at "max-width: 600px" (Teleflora campaign 58: built at 600px, breakpoint 600px). Proofs now render at the template's desktop width (at least 640px, and above the template's widest mobile breakpoint), then scale down to fit the card, keeping the desktop layout like Bluecore's proofs. Mobile view is unchanged.

## Pre-prod 1.2.20

- Fix: proofs failed to finish with "proofsWord is not defined" (a helper removed by mistake in 1.2.19).

## Pre-prod 1.2.19

- Design filter: up to 8 designs, one chip per design. More than 8: chips for designs shared by 2+ proofs and one chip listing the rest by letter ("C D F +6 · 1 proof each"). More than 5 shared designs: a single "Design" dropdown instead of chips. When no design is shared, the chips and the All proofs / Group by design switch are hidden and the header says "every proof is different".
- Removed the "Only 1 proof" and "differs from A in ..." notes under the badge; only "N link variants (tracking codes differ)" remains, for designs that look the same but whose link or image URLs differ.

## Pre-prod 1.2.18

- Audience size in the top line: "Here's a sample of what your **~1.2M** customers in <segment> will receive." Static segments show the exact count; dynamic segments show IO's estimated audience with "~" (full figure on hover). The number appears once IO answers; without one the line reads as before. The footer is shortened to "Showing 16 of ~1.2M".
- Design badge on each card says it once: the letter in its circle plus the count ("(A) 5 proofs"), with the full meaning on hover. Designs with a single proof use a quieter grey badge so shared designs stand out. Group by design headings keep "Design A · 5 proofs".
- Design filter: chips only for designs shared by 2+ proofs, plus one chip for the rest; a dropdown past 5 shared designs; hidden when no design is shared ("every proof is different").
- Estimated Template Size shows the average only again (the smallest-to-largest range is gone).

## Pre-prod 1.2.17: designs you can tell apart

- **Design badges replace "Unique" / "Shared by N".** Each distinct email in the sample gets a letter and colour: "Design A · 3 proofs". A is the design with the most proofs; letters stay put when more proofs are loaded. Hovering a card outlines every proof with the same design and dims the rest.
- **What makes a design different**, under the badge: "Only 1 proof", "2 link variants (tracking codes differ)" when proofs look the same but their link or image URLs differ, and "differs from A in text / images / links" against the most common design.
- **Header:** "N proofs · M designs" next to the size; Estimated Template Size also shows the smallest and largest proof (average; X to Y KB).
- **Design chips** (All, A x3, B x2, ...) under the header filter the grid to one design.
- **All proofs | Group by design** replaces "Unique first | Similar together". All proofs is the default. Group by design shows one section per design (most proofs first), extra proofs stacked behind a "+N more" tile. Fix: clicking the option that's already active no longer flips to the other one.
- **Audience size** under the proofs: "Showing 8 of N customers in this audience". Static segments use IO's segment count; dynamic segments use IO's own Estimated Audience (the figure on the segment page), marked as an estimate.

## Production 1.2.0 (= pre-prod 1.2.16): proof page

- **Proof page in a new tab.** "Open in new tab" in the proof popup opens the campaign's IO address with the proof after a '#'. The page shows the campaign name, "Proof for <customer>" (linked to their IO profile), estimated size, subject and preheader, the email (Desktop, or Mobile inside a phone frame), and **Send test email** on the right. Nothing is stored: the tab renders the proof again from the campaign's saved design under the viewer's own IO login.
- **Share** (copy the link, for IO users with ProofSet) and **Visit campaign** (opens the campaign in a new tab).
- **Mobile view as a phone:** grey frame at real 390 x 844 proportions (scaled to fit), Dynamic Island, the viewer's real time in the status bar, home indicator; the email scrolls inside the phone with no visible scrollbar.
- **Campaign name** above "Proof for ..." in the popup.
- **IO-style toasts** at the bottom right.
- Fixes: no sliding when switching Desktop / Mobile (IO's global transitions are switched off for ProofSet's elements); the active view button keeps its look on hover; one "Sending…" label while sending.

## Pre-prod 1.2.16

- Proof page: the campaign name in the header is no longer cut off; long names wrap onto a second line.
- Proof page: "Estimated size" now sits right under "Proof for ...", above the subject line. The Desktop / Mobile switch moved up to the same row as "Proof for ...".

## Pre-prod 1.2.15

- Fix: switching Desktop <-> Mobile slid the email / phone across the screen. IO's own stylesheet gives many elements "transition: .5s" (all properties), which ProofSet's elements inherited. ProofSet's drawer, popup, proof page and toasts now opt out, so the switch happens in place, centred; only ProofSet's own small effects (tooltips, card lift, Copy button) keep their animation.
- The active Desktop / Mobile button keeps its blue look on hover.
- The phone's status bar shows the viewer's real local time (e.g. 4:27), updated while the phone is on screen.

## Pre-prod 1.2.14

- Mobile view phone: grey / silver frame instead of near-black.
- Real phone proportions, as in Chrome's device toolbar (iPhone 12 / 13 / 14: 390 x 844). The email renders 390px wide; when there's less room, the whole phone is scaled down (CSS zoom) instead of being made shorter, so the shape never changes. Tooltip: "Mobile view (390 x 844)".

## Pre-prod 1.2.13

- Send test: while sending, only the button says "Sending…" (the extra "Sending…" line under the form is gone).
- Mobile view (popup and proof page) is shown inside a modern phone drawn in CSS: rounded bezel with side buttons, Dynamic Island, status bar (9:41, signal, Wi-Fi, battery) and home indicator. The email (375px wide) scrolls inside the phone's screen with no visible scrollbar; the phone is sized to fit the space available. Desktop view is unchanged.

## Pre-prod 1.2.12

- Toasts now look like IO's own: white card at the bottom right, green left edge, green check icon (IO icon set), dark text and a close "x". They close by themselves after 6 seconds.
- Proof page: removed the "Personalized with this customer's data. Shows the campaign's saved design ..." note.
- Mobile view (popup and proof page): scrollbars are hidden while scrolling still works.

## Pre-prod 1.2.11

- Proof page header: "by Proofly" and the version are centred under the ProofSet logo; the campaign name is larger (1.6em).
- Share: IO link icon on the button; an "x" closes the popover; Copy now changes to a green "Copied" with a check (and a "Link copied" tooltip), then back to "Copy".
- Visit campaign: IO icon, and it opens the campaign in a new tab (the proof page stays open).
- "Proof for <customer>" on the left links to the customer's IO profile; the separate customer box on the right is gone, so the email isn't repeated. The personalization / saved-design note moved under the subject. The right side now holds only Send test email.

## Pre-prod 1.2.10

- Campaign name (from IO) above "Proof for ..." in the proof popup, and next to the ProofSet logo on the proof page.
- Proof page: "Proof for <customer>" sits above the subject line; the size reads "Estimated size: X KB".
- Proof page: "Back to campaign" is now **Visit campaign**, a link to the campaign's Design step (ctrl / cmd-click opens it in a new tab).
- Proof page: **Share** button (top right) opens a small popover with the link, a note that it opens only for IO users with access to this panel and ProofSet installed, and a **Copy** button that shows "Copied".

## Pre-prod 1.2.9

- "Open in new tab" in the proof popup now opens a full **proof page**: the campaign's own IO Design address with the proof after a '#' (`#proofset=1&p=<Profile ID>&l=<masked email>&v=<variation>`). ProofSet shows the proof on the left (subject, preheader, size, flags, Desktop / Mobile) and, on the right, the customer (linked to their IO profile) and the Send test email form (same as the popup; the toast confirms, the page stays open).
- Nothing is stored anywhere: the new tab loads the campaign under the viewer's own IO login and renders the proof again from the **saved** design, which is exactly what a test sends. The page says so, and warns if IO opened a different variation than the link was made for.
- Works for anyone with IO access to the panel and ProofSet installed; the link survives reloads and can be shared with them. Without ProofSet it is just the campaign's Design step. "Back to campaign" closes the page and clears the '#' part.
- If IO sends a logged-out viewer to its login first, the request is kept in that browser tab for 15 minutes and the page opens once the campaign loads.
- Test profile links show the proof without personalization; a listed address with no IO profile still opens the static view.
- The Send test form is now shared by the popup dialog and the proof page.

## Production 1.1.0 (= pre-prod 1.2.8)

- Send test email from the proof popup: recipients (up to 15), IO's authorization tick, personalized as the proof's customer, same request as IO's own Save and Send; success toast, the proof stays open.
- The ProofSet button is disabled until the Design step has a design.

## Pre-prod 1.2.8

- Fix: the ProofSet button was clickable on a Design step with no design yet. It is now disabled (greyed, with a hover note "Add or build a design for this email first") until the editor has an email to preview, and turns on by itself once a design is added. The check reads the editor's HTML only when it changes.

## Pre-prod 1.2.7

- Send test email from the proof popup. The test icon opens a "Send a test email" dialog over the proof:
  - Up to 15 addresses as chips (Enter, comma, Tab or paste; invalid ones are marked red), pre-filled with the addresses IO remembers for test messages.
  - "Authorized to send to the added email addresses" must be ticked for each send, like IO.
  - The test is personalized as the proof's customer (IO's `receiveAs` = their Profile ID). The test profile and listed addresses with no IO profile are sent as IO's Anonymous, and the dialog says so.
  - Uses the same request as IO's own "Save and Send": `POST /newsletter/{id}/test-campaign` with the recipients, the active variation and the customer.
  - IO sends the saved design, so if the editor has unsaved changes ProofSet stops and offers "Save in IO and send" (IO's own save of the Design step; nothing is saved without that click).
  - On success the dialog closes, the proof popup stays open, and a toast confirms "Test email sent successfully on <addresses>". Errors from IO stay in the dialog.
  - Esc or a click outside closes only the dialog; the arrow keys don't change proofs while typing. Hidden for IO roles that can't send tests.

## Production 1.0.0 (first public release, = pre-prod 1.2.6)

First release for everyone. It contains everything validated in pre-prod up to build 1.2.6 (listed below under "Pre-release history"):

- Proofs for a sample of the campaign audience, 8 at a time with "Load more proofs"; static and dynamic segments, plus Email Address rules that list addresses.
- Searchable segment picker under "Change audience", with Reset audience.
- Design grouping (Unique / Shared by N) with Unique first / Similar together sorting.
- Proof popup: slider, fixed height, Desktop / Mobile, open in new tab, profile links, tooltips.
- Drag & drop editor emails with product recommendation blocks, Liquid and legacy templates.
- Invalid segment warning with a test proof for test@useinsider.com.
- Tracking pixels neutralised in previews, "View in browser" fixed, page scroll locked while open.
- Update badge with "Refresh to finish".

Production (main) starts its own numbering at 1.0.0 with this release; pre-prod keeps its own numbering (currently 1.2.6) and goes on from there. Production 1.0.0 = pre-prod 1.2.6. The pre-release notes are kept below for reference.

# Pre-release history

## 1.2.6 (pre-prod build)

- While ProofSet is open, the IO page behind it no longer scrolls (overflow hidden on the page); while a proof popup is open, the proof grid behind it no longer scrolls. Both are put back exactly as they were on close.
- The loader no longer shows a customer count before it knows one: "Gathering customers from "<segment>"…" (and "Rounding up some lucky subscribers…").
- Campaigns whose Recipients rule lists email addresses directly (Attributes: Email Address is / contains a@x.com, b@y.com) are now picked up as the campaign's audience. ProofSet previews each listed address (by email address, like IO's own picker), 8 at a time, and links the address to its IO profile when IO returns one. Partial values such as "@brand.com" are ignored. The addresses are kept only in this tab (sessionStorage); localStorage keeps just a count. A saved segment in the same rule still takes priority.

## 1.2.5

- The segment picker now opens as a dropdown right under "Change audience" in the header (search field + list; a pasted segment link still works with Enter), instead of a separate bar across the drawer. It closes on pick, Esc or a click outside.
- The link's label shows where you are: "Change audience" for the campaign's own audience, "Select audience" when no audience is known, and the chosen segment's name (up to 28 characters, full name on hover) after you pick one by hand. Reset audience puts it back to "Change audience" / "Select audience".
- The picker no longer opens by itself when a segment is invalid or the audience is unknown; the warning above the test proof points to it instead.

## 1.2.4

- Reset audience now shows whenever you picked a segment by hand, including for campaigns with no segment ProofSet can use (for example, attribute rules, or a campaign whose Recipients step was never opened). Resetting there removes the chosen segment and shows the test proof for test@useinsider.com with the "couldn't find this campaign's audience" note. When the campaign's own segment is known, Reset goes back to it as before.

## 1.2.3

- Fix: reopening ProofSet showed every proof loaded earlier in the tab (e.g. 24 after two Load mores). It now always opens with the first 8 (same customers, from cache) and Load more adds the next 8 on click.
- Slider tooltips read "Previous proof" / "Next proof" (the arrow keys still work).
- Change audience is now a searchable segment picker: type part of a segment name (or its ID) and pick it from the list, with Up / Down / Enter or the mouse. Static and dynamic segments are listed together with their type and ID; the current one is marked. The two segment lists are loaded once, when the field is first used, and kept for 10 minutes; searching happens in the browser. Pasting a /static-segments/ID or /dynamic-segments/ID link still works.

## 1.2.2

- Load more proofs now adds the new proofs below the ones already on screen. The grid no longer rebuilds or jumps to the top: existing proofs stay as they are, the new cards fade in, and the drawer scrolls gently to the first new one. The chosen sort (Unique first / Similar together) is kept.
- Fix: emails built in IO's drag & drop editor with product recommendation blocks ("You May Also Like") showed empty proofs. ProofSet now sends the same extra fields IO's own "Previewing As" sends (the recommendation feed URLs and the plain-text version), so those blocks are filled.
- Segment check: if the campaign's segment (or a pasted one) has no customers, or none of them has an email address, ProofSet shows a warning ("This seems to be an invalid segment... Please link or choose a valid segment"), opens the segment field, and shows a single proof for test@useinsider.com instead of a blank drawer. The same test proof shows when no audience is known yet. The test profile is not linked to any profile; hovering it shows "Test InsiderOne Profile".
- Customers without an email address are no longer picked for proofs.

## 1.2.1

- Fix: a tab that already had a sample saved by an older version kept showing those 10 customers with no "Load more proofs". Samples saved before 1.2.0 are now ignored, so ProofSet gathers a fresh 8 (one segment lookup) and the button appears.

## 1.2.0

- Proofs load 8 at a time. A "Load more proofs" button under the grid adds the next 8 from the same shuffled sample (no new segment call; proofs already shown come from cache, so only the new customers are rendered). It disappears once every loaded customer is shown. Refresh Proofs starts over with a fresh 8.
- Proof popup slider only goes through the proofs that are on screen in the grid, in the grid's order.
- Proof popup has a fixed height, so it no longer jumps in size while moving between proofs.
- Subject line, preheader and the slider sit in their own bar above the email and stay put while the email scrolls. The slider is on the right; a long subject wraps after 60% of the row.
- Popup is 800px wide with 10px of space between the bordered box and the email (740px for the email).
- Tooltips on every icon in the popup: Desktop view, Mobile view, Send test message (coming soon), Open in new tab, Previous / Next proof, Close.

## 1.1.0

- Slider in the proof popup: previous / next buttons with a "3 / 10" position, and the Left / Right arrow keys, through every rendered proof in the grid's current order (sorting included). Proofs change with a short, calm slide (out 160 ms, in 260 ms; none if the system asks for reduced motion). Desktop / Mobile stays as chosen while sliding.
- Icons from IO's own sprite: Desktop (line-desktop), Mobile (line-architect-app-push), Send test message (line-architect-test-journey; disabled, coming soon), Open in new tab (line-export), slider chevrons (line-chevron-left / right). Order: Desktop, Mobile, Send test message, Open in new tab.
- Customer emails link to their IO profile (/user-profiles/<Profile ID>, new tab) on the cards and in the popup title. The Profile ID already comes with the segment list, so this adds no calls to IO.
- Subject line and preheader moved out of the bordered email box, just above it.
- Popup header and body are white; only the email itself brings its own background.

## 1.0.9

- Fix: the Update badge did not appear after a new release. The last check's result ("latest is 1.0.6") was kept for 6 hours, even after Tampermonkey had already updated the script past it, so the newer 1.0.8 was never looked up. Now a saved result older than the installed version is ignored, results expire after 30 minutes (was 6 hours), and the check also runs when you come back to the IO tab. All checks call GitHub only (1 KB each), never IO.

## 1.0.8

- Proof popup: Desktop / Mobile switch and "Open in new tab" are icon buttons (with tooltips and screen-reader labels).
- White background behind the email; the email sits in a bordered box (drawn as an outline, so a 700px email still has no sideways scroll).
- Subject line and preheader moved into the top of that box, right above the email copy, instead of under the customer's email address. Long subjects wrap and never widen the popup.

## 1.0.7

- Fix: the Desktop switch in the proof popup stayed at mobile width. Responsive templates (e.g. width="700" with max-width:100%) shrink to 375px in Mobile, and switching back re-measured the email before it had grown again. Desktop now uses the width the template is built at (its widest declared table width, 700px for the Teleflora template; 600px if none), growing only if the content is genuinely wider.
- Proof popup: no shadow around the email frame.
- Cards: 5px inner padding.
- Header: version shown as a superscript on "ProofSet" (8px), with "by Proofly" right-aligned under the wordmark.
- Click the version superscript to check for an update immediately (ignores the 6-hour wait); if a newer version exists, the Update badge appears on the button.

## 1.0.6

- Update notice on the ProofSet button. When a newer version is published on this build's own branch (main for production, pre-prod for pre-prod), an orange "Update vX.Y.Z" badge appears on the button. Clicking it opens a small prompt with Later / Update; Update opens the Tampermonkey install page in a new tab and the badge turns into "Refresh to finish". On returning to the IO tab the prompt asks to refresh (with a reminder to save the design first). After the refresh, the button briefly shows "Updated to vX.Y.Z".
- The version check calls GitHub only (never IO), at most once every 6 hours, only when the ProofSet button is added on a Design page, and fetches just the first 1 KB of the script. If GitHub cannot be reached, nothing is shown.
- `VERSION` constant in the code drives the drawer label; `build.js` refuses to build if it differs from `@version`.

## 1.0.5

- Fix: the "Sort by design" control disappeared for some audiences (often a custom audience chosen via Change audience). It was shown only when the sample had more than one distinct design. It now shows whenever 2 or more proofs rendered, for any audience; when every customer sees the same design, the options are disabled and marked "all the same", with the reason on hover.

## 1.0.4

- Card hover: the card lifts 10px with a soft shadow (0.5s transition); the whole card is clickable with a pointer cursor.
- New proof popup, 740px wide with 20px padding (700px for the email). The email shows at the width it was built at (measured: 600px for most templates); the popup scrolls sideways only when that width is more than 700px. Long emails scroll inside the popup.
- Popup header: "Proof for <masked customer>", subject, preheader, size, design tag and any warnings, a Desktop / Mobile (375px) switch, and "Open in new tab" (this customer's proof, trackers removed). Close with the X, Esc or a click outside.

## 1.0.3

- Fix: pages kept loading forever. The email's tracking pixel (pxl.mon-trk.com, carrying the partner code) never answers preview traffic, so every proof card, the full-size view and the "View in browser" tab waited on it indefinitely. Tracking images (tracker hosts, 1x1 or hidden images) are now replaced with a blank 1x1 in everything ProofSet displays, so viewing a proof never fires a tracker or counts as an open. Size, design grouping and the Gmail check still use the untouched email.
- Lighter on IO:
  - Rendered proofs are cached for the page's lifetime; reopening ProofSet with the same customers and an unchanged design makes no new calls to IO.
  - Segment customers are reused for 10 minutes, so Refresh Proofs does not query IO's segment service again.
  - At most 2 preview renders in flight (was 3); segment polling capped at 8 checks, 2 s apart (was 15 at 1.5 s), and only after a user click.
  - The page watcher runs at most once a second, only on a campaign's Recipients or Design step, and makes a network call only when the Recipients segment rule changes.

## 1.0.2

- Fix: "View in browser" still opened IO's unfilled link on heavy emails. 1.0.1 rewrote the link after the preview iframe's `load` event, which waits for every remote image and tracking pixel, so on real emails it often had not run yet when the link was clicked. The link is now rewritten in the HTML before it is shown, independent of loading.
- Recognises the token raw, HTML-escaped and percent-encoded (`<%ins_view_in_browser%>`, `&lt;%...%&gt;`, `%3C%ins_view_in_browser%%3E`, `%3C%25...%25%3E`).
- All links in the full-size view open in a new tab.

## 1.0.1

- Fix: "View in browser" in the full-size proof view. IO's link uses the send-time token `<%ins_view_in_browser%>`, which IO fills (and creates the hosted page for) only when an email is actually sent; preview renders, including IO's own "Previewing As", leave it unfilled, so the link led nowhere. ProofSet now points it at that customer's own rendered proof, opened in a new tab with scripts blocked (CSP `script-src 'none'`) and a readable tab title. Other links are untouched; temporary links are released when the drawer closes.
- Pre-prod build: `ProofSet.preprod.user.js`, generated by `build.js`, with its own name, namespace and update URL (`pre-prod` branch) so it installs alongside production; PRE badge on its button and "pre-prod" in the drawer. Button, wrapper and stylesheet ids are now per build so both can run on the same panel.

## 1.0.0 (first internal stable build, superseded)

- First stable release. Same functionality as 0.6.3, marked stable.
- Added Tampermonkey @updateURL / @downloadURL / @homepageURL pointing at this repo's main branch, so installs update automatically.

## 0.6.3

- Design tag sits on the card's top border at the top-right, half outside and half inside.
- Header sizes: version 8px, "by" 12px, Proofly logo 16px tall.

## 0.6.2

- Design tag (Unique / Shared by N) moved to the top-right corner of each proof card, next to the size. Warnings (Gmail clipping, unrendered Liquid, errors) stay in a row above the Subject line and only show when present. Long emails truncate with an ellipsis.

## 0.6.1

- Official Proofly logo (tagline removed) shown after "by" under the ProofSet wordmark, embedded in the script.

## 0.6.0

- Reset audience: the campaign's own audience (from the Recipients step) and a segment chosen via "Change audience" are now stored separately. When a different segment is in use and the campaign's audience is known, a "Reset audience" link appears next to "Change audience" and brings back proofs for the real audience. Hidden for campaigns with no audience or one ProofSet could not read. Choosing the campaign's own segment via a link also counts as a reset. Old saved audiences migrate automatically.
- Design tag reads simply "Unique" or "Shared by N" (no Design A/B letters); hover for details. Design tag and card flags moved above the Subject line, so nothing sits on top of the email content.
- "by Proofly" now shows a Proofly logo slot. Set PROOFLY_LOGO_SRC to the official logo (URL or data: URI); until then a stand-in uses Proofly's CTA icon and brand colour.

## 0.5.0

- Theme follows the IO panel brand: primary #0a2ecc, subtle #dae1fb, text #2c3546 / #656f85, Figtree, 4px radius, regular-weight buttons. ProofSet CTA is an outlined primary button, 40px like IO's footer buttons.
- New logo area: "ProofSet" wordmark in primary blue, with a small uppercase version tag and "by Proofly" underneath.
- Audience section is now on demand. When the audience is known, only a "Change audience" link sits next to Refresh Proofs (hover shows the current segment) and the segment name appears in the summary line. The link field shows automatically only when no audience is found, or when "Change audience" is clicked (with Cancel).
- Spacing and mobile header fixes.

## 0.4.0

- Theme matches Proofly: brand #b54708, Figtree font, 4px radius, badge style. ProofSet CTA is an outlined brown button with a grid icon, same height as Proofly's.
- Drawer header shows "by Proofly" under ProofSet.
- Sort is now a small segmented control ("Sort by design: Unique first | Similar together") with the active option highlighted. Original order until one is picked; clicking the active option switches to the other.
- Opening ProofSet with a known audience renders proofs straight away (previously it stopped at a "No users picked" screen until Refresh Proofs was clicked). Refresh Proofs also re-reads an audience saved after the drawer opened.
- Audience capture on the Recipients step is silent (no toast).
- Footer CTA placement fixed: ProofSet sits in its own wrapper in the footer bar, in one row between Proofly and "Preview and Test Message", instead of stacking inside IO's button wrapper.

## 0.3.0

- Design grouping fixed: proofs are compared by what the customer sees (visible text, images, link destinations), ignoring per-customer tracking (link query params such as srccode / promotion, and tracking pixels). Previously every proof showed as unique because tracking codes always differ. Labels now read "Design A · shared by 2" / "Design D · unique".
- New sort CTA above the proofs: first click shows unique designs first, next click groups similar designs together (largest group first), and so on.
- Layout: audience/link section moved to the top, message below it. Size and design summary on a second, smaller line with the size in bold.
- Drawer width set to min(100vw, 96vw); responsive below 768px (wrapping audience row, single-column cards, smaller controls).
- Cards scale the email uniformly to the card width (no fixed 0.5 scale), so proofs fill the card at any width.
- Full-size modal: fits the screen, scrolls internally for long emails and shrinks to fit short ones; close with X, Esc or clicking outside. Fixed the email collapsing to a 150px strip (height was never applied) and the right edge being clipped by the scrollbar.
- Subject falls back to the variation's saved subject when the editor getter is empty.

## 0.2.1

- Customer-facing wording: "Here's a sample of what your customers in '<segment>' will receive." No mention of random selection in the UI.
- Loading step reads "Gathering 10 customers from '<segment>'…".

## 0.2.0

- Submitting a segment link (button or Enter) now picks customers and renders proofs straight away, instead of stopping at the Refresh Proofs screen.
- Loading screen with spinner, current step and rotating light-hearted messages; live "Rendering proofs: X of 10 ready" progress.
- Buttons and the link field are disabled while work is in progress.
- Replaced the "Identical to N other proof(s)" flag with Version labels (Version A, B, ...) and a summary of distinct versions, including a warning when every customer gets the same email.
- Clearer empty state when the campaign's audience is unknown.

## 0.1.0

- First draft: ProofSet button on the Design step, audience capture from the Recipients step or a pasted segment link, 10 customers stored in sessionStorage, proofs rendered via IO's preview request in sandboxed iframes, size and Liquid flags.
