import asyncio
import signal
from collections.abc import Callable


def stop_on_signals(stop: Callable[[], None]) -> None:
    """Route SIGTERM/SIGINT to a graceful stop instead of the default instant kill.

    Installed before other servers start. With ``SERVE_API=1`` uvicorn runs with
    ``lifespan="off"`` so it does not close the database pool until ``run()`` finishes
    draining the worker.
    """
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop)
