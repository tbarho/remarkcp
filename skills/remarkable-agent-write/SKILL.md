---
name: remarkable-agent-write
description: Use only when the user explicitly asks you to write typed text or handwriting-style text into a page of a reMarkable notebook through the reMarkCP MCP server.
---
# remarkable-agent-write

This changes the user's notebook. A bad write can only be undone by restore.

- Write only on the user's explicit ask for this write. Never on your own initiative.
- These tools exist only when the server has REMARKCP_ENABLE_WRITES=true and at least one notebook id in REMARKCP_STROKE_WRITE_IDS. If they are not in your tool list, stop and say writes are off.
- The notebook must be on the server's write allowlist, the REMARKCP_STROKE_WRITE_IDS setting. Never widen it without the user's explicit yes. If it isn't listed, stop and say so.
- Default to writing on a fresh, empty page. It needs no wait, and nothing of the user's can be overwritten. There is no add page tool for notebooks (append_pdf_page adds a last page to an allowlisted PDF document, not a notebook; add_image_page saves an image as its own PDF document, not as a notebook page), so use a blank page the user already added. On a blank page use write_page_text: write_page_strokes by default refuses a page with no ink, and its new layer option is unproven on devices. A page with no ink file at all (for example a newly added page never written on) is refused by both tools; if so, stop and tell the user.
- To write on an existing page, wait until the notebook has been unchanged for about 10 minutes (lastModified). Ink still on the tablet isn't in any backup, and a write that lands first can lose it.
- Back up first with backup_document, keep the backupId, and pass that page's rmHash from the backup result as expectedPageHash.
- Words: write_page_text (typed, 1 to 1000 printable ASCII characters, refused if the page already has typed text). Short handwriting-style text: write_page_strokes (at most 60 characters, letters, digits, space and . , ! ? ' " - : ; ( ) / only; refused, before any backup, if the page would end with more than 5000 strokes). Neither draws free shapes.
- Confirm with render_page and read_document; report before and after non-white pixel counts and the backupId.
- On failure, restore_document with the backupId and tell the user. Restore wipes every change since the backup, including newly synced ink. There is no delete tool.

Privacy: page content goes only to the user who asked; never into logs, memory, notes, file names or other agents' briefs.
