"""00_notes.json: the explore loop's scratchpad and evidence ledger. Moved to `app.harness.evidence_loop.ledger`
and `app.harness.evidence_loop.workspace`; this shim keeps resume's imports working."""
from app.harness.evidence_loop.ledger import Evidence, Notes, add_evidence, empty_notes, ledger_text
from app.harness.evidence_loop.workspace import NOTES_FILE, load_notes, save_notes

__all__ = [
    "NOTES_FILE", "Evidence", "Notes", "add_evidence", "empty_notes", "ledger_text", "load_notes",
    "save_notes",
]
