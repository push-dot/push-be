import logging
import os

from sms_api.sens import keys_from_env, sens_sender
from sms_api.server import make_server


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    send = sens_sender(keys_from_env(os.environ))
    server = make_server("0.0.0.0", int(os.environ.get("SMS_API_PORT", "8092")), os.environ.get("SMS_API_SECRET", ""), send)
    server.serve_forever()


if __name__ == "__main__":
    main()
