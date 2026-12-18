"""Optional LangChain and LlamaIndex adapters.

Imports of those libraries stay inside functions. A missing install uses the
legacy path.
"""

from app.framework.log_event import EVENTS, log_event

__all__ = ["EVENTS", "log_event"]
