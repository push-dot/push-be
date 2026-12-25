"""push-bot's API: every /api/v1 route the AI side answers for the app and the personal web chat."""

from app.observability import init_observability

init_observability("push-bot", fastapi=True)

from app.main import create_app  # noqa: E402 - observability starts before app imports

app = create_app(audience="personal")
