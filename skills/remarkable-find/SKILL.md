---
name: remarkable-find
description: Use when you need to locate a notebook, document or page in the user's reMarkable library through the reMarkCP MCP server, by name or by what is written on it.
---
# remarkable-find

Read only.

- Search the page index with search_pages before walking folders or pages one at a time.
- search_pages exists only when the server has a page index database. If it isn't in your tool list, use search_documents or list_documents, then read_document.
- Search matches the user's own wording, so a miss is not proof. Try another phrasing or two before saying it isn't there.
- A hit gives a page id, not a page number. Map it to a page number by reading the notebook with read_document and matching the snippet.
- search_documents matches names only. Use it when the user names a document; fall back to list_documents.
- Empty OCR can mean the page isn't indexed yet. Render it with render_page and look.

Privacy: page content goes only to the user who asked; never into logs, memory, notes, file names or other agents' briefs.
