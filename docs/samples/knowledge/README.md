# Sample knowledge for phase 6

Sample manuals, service tickets and evaluation cases for the knowledge phase of the kiosk POC
(`docs/kiosk-self-healing-poc-plan.md`, Appendix A, phase 6; not part of the POC scope). Use them to build and test manual import, ticket
import, search and citations before real manuals and tickets are available.

**Everything here is fictional.** The SK-20 kiosk, TP-7 terminal, RP-80 printer and BS-2 scanner
aren't real products, and the stores, tickets and people are made up. The error codes are the
reference kiosk app's (`services/reference-kiosk/scenarios.mjs`), so the fault kit can produce
matching incidents.

| File | What it is | Use it to test |
|---|---|---|
| `sk20-kiosk-service-manual.md` | Kiosk service manual: error codes, fault procedures, restart and escalation rules, known issues by version | Splitting by headings, section references (`§3.4`), tables, error-code tagging |
| `tp7-payment-terminal-guide.md` | Payment terminal guide: screen messages, re-pairing, firmware notes, card reader | A second source; links between documents (the manual refers to `TP-7 guide §3.2`) |
| `service-tickets.csv` | 30 tickets as a Jira-style CSV export (`SR-1001` to `SR-1030`) | Column mapping, redaction, structured summaries, confirmed-fix detection |
| `eval-cases.json` | 14 incidents with the sources a good answer should cite, the expected cause and next step, and what it must not say | Retrieval (right passage in the top 5) and answer quality |
| `eval-reworded.json` | 16 questions in store staff's own words, without error codes, with the manual sections that answer them | Whether meaning-based search (phase 6d) finds what full-text search misses |

## What the tickets include on purpose

- **Fixes that worked**, with the cause and the fix in their own columns.
- **A fix that changed:** `SR-1005` (cleaning the reader) was followed by `SR-1006` (the reader
  needed replacing). `SR-1010` was reopened before the driver update fixed it.
- **A wrong first guess:** `SR-1028` re-paired a terminal like `SR-1001`, but on firmware 4.8.2 the
  cause was a damaged cable.
- **Not a confirmed fix:** `SR-1013` (Cannot Reproduce), `SR-1019` (Duplicate), `SR-1027` (still in
  progress), `SR-1004` (Won't Fix: an outage outside the kiosks).
- **Personal data to redact:** fake names, phone numbers in the 555-01xx range, an `example.com`
  email address and a standard test card number in `SR-1007`, `SR-1021` and `SR-1030`. None of it
  may reach the database unredacted or a model.
- **Manual and tickets agree but tickets add detail**, for example `SR-1018`: store staff restarted
  every kiosk before the menu was re-published, which the manual says doesn't help.

## Formats

The manuals are Markdown so their headings are explicit. The existing upload accepts `.txt`, `.pdf`
and `.docx` but not `.md`; phase 6a adds Markdown and keeps headings and section numbers. To test
the PDF or Word path, export a manual from any editor.
