---
name: remarkable-print
description: Use when the user wants one or more reMarkable pages printed on a printer they can reach.
---
# remarkable-print

Print only the pages the user named.

- Find the document id and page numbers (counted from 1) with remarkable-find, then render_page each one.
- Save each PNG as a file on a computer that can reach the user's printer, with no page text in the file name.
- If a render is blank or nearly blank, stop and tell the user. Don't print it.
- Use the default printer. If there is none, ask the user which printer to use. Scale each page to fit one sheet.
- Claim success only when the print system shows a job id, including in completed jobs, because fast jobs leave the queue. Report the job id and the printer.
- If you can't reach a printer, give the user the files to print themselves.

Privacy: page content goes only to the user who asked; never into logs, memory, notes, file names or other agents' briefs.
