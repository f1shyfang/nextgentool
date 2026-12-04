# Source library design notes

These notes describe the implemented `/knowledge/` surface in `knowledge-library.tsx` and `knowledge.css`. This is a functional extension of the existing investment tools starter, with inherited Arial/Helvetica/sans-serif typography and a teal accent. It is not a new brand direction and does not redefine the public website or account surfaces.

## Layout and hierarchy

The page uses a centered shell capped at 1200px, a pale `#f4f7f9` background, and dark `#17212b` text. Desktop gutters are 2rem; below 760px they become 1rem. The source-library heading scales from 2rem to 3rem. Introductory copy sits below the heading, with creation actions alongside it on desktop and below it on mobile. The Workspace breadcrumb returns to `/dashboard/`.

Sections use generous vertical separation rather than decorative cards. Creation and detail forms occupy white, bordered panels with 12px corners. The library remains a table, preserving relationships among title, type, visibility, status, and update date.

## Color and controls

The operative accent is `#116c65`, used for primary buttons, source-title actions, links, selection, and carets. Primary hover darkens to `#0b5751`. Supporting text uses `#52616b`; structural borders use `#d2dde2`. Controls have white surfaces and modest 5–6px corners. Keyboard focus receives a 3px `#147d74` outline with a 3px offset. Disabled buttons lower opacity and use a blocked cursor; disabled inputs retain readable text on a pale surface.

The local-development banner uses a pale teal surface (`#e2efed`) and dark teal text (`#21534e`). Errors use dark red (`#8a2925`) on pale red (`#fff0ed`). Success notices use dark teal text. State is also communicated through explicit words, not color alone.

## Table and responsive behavior

Column headings sit on `#edf2f4`; rows use restrained bottom rules. Source titles are wrapping text buttons with version metadata underneath. The selected row uses `#eaf4f1`. Dates use tabular numerals. The table scrolls horizontally inside its own wrapper on narrow screens; the page itself should retain the viewport width. The wrapper uses a teal-tinted scrollbar. Mobile filters remain adjacent; creation and edit form columns stack.

## Forms and states

Fields use associated labels, explicit visibility options, and task-specific hints. New-note and upload composers appear inline. File guidance names permitted formats and the 10 MiB limit. Loading, saving, empty library, unmatched filters, request failures, permissions, and version conflicts have explicit copy. Conflict recovery preserves the draft and explains how to retain it before reloading. Live status feedback announces successful actions. Detail headings receive focus after opening a source; creation focuses the title input. Deletion uses a confirmation naming the source and version-history consequence.

Keyword content search appears above the source library with an explicit submit action and a separate source-type control. Existing library filters continue to match metadata only. Results expose version and section/page locators, with plain text excerpts and an expanded passage view linked to its source version. Processing states are written as Queued, Processing, Searchable, Failed, and Blocked; owners can retry failed processing. A manual processing-status refresh preserves any open editing draft. Downloads require a clean scan. Semantic search and cited answers remain later stages. Private versus firm visibility and version history remain findable near the relevant source or form. Illustrative review records must be labeled synthetic; they are not customer or research evidence.

## Review evidence

The processing-stage finish review inspected `.impeccable/review/knowledge-processing/desktop.png`, `mobile.png`, and `user-503.png` from the repository root. Full-page captures used 1280×900, 390×844, and 503×900 viewports. Mobile document width was verified as 390px. The reviewer found no material visual issue within this prescribed extension. Screenshots show the populated searchable library and search form; result, passage, failure, and draft-preservation interactions were inspected in source and exercised by six React component tests. Live browser activation checks were limited by controller event delivery; real scanner/worker/API verification is recorded separately in the processing plan.
