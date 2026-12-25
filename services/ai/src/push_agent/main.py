"""push-agent's API: a company conversation's read routes, the chat wake and /healthz.

Employer turns arrive as queue jobs, so there is no employer-only route.
"""

from app.observability import init_observability

init_observability("push-agent", fastapi=True)

from app.api.routers import conversations  # noqa: E402 - observability starts before app imports
from app.main import create_app  # noqa: E402 - observability starts before app imports
from push_agent.harness.spec import register  # noqa: E402 - observability starts before app imports

register()
app = create_app(routers=(conversations.router,), audience="company")
