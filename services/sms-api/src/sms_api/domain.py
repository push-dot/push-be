from collections.abc import Callable
from enum import Enum


class SendResult(Enum):
    SENT = "SENT"
    INVALID_REQUEST = "INVALID_REQUEST"
    NOT_CONFIGURED = "NOT_CONFIGURED"
    REJECTED = "SENS_REJECTED"
    TIMEOUT = "SENS_TIMEOUT"
    UNREACHABLE = "SENS_UNREACHABLE"


# The number, the text, and the id core gave this send: the only one of the three that a log may name.
Send = Callable[[str, str, str], SendResult]
