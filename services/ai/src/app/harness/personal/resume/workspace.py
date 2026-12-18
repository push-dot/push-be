"""00_notes.json: the explore loop's scratchpad and evidence ledger. Moved to `app.harness.evidence_loop.ledger`
and `app.harness.evidence_loop.workspace`; this shim keeps resume's imports working."""
from app.harness.evidence_loop.ledger import Evidence, Notes, add_evidence, empty_notes, ledger_text  # noqa: F401
from app.harness.evidence_loop.workspace import NOTES_FILE, load_notes, save_notes  # noqa: F401
