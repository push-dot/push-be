import socket
import threading
import unittest

from sms_api.sens import IPv4HTTPSConnection, ipv4_connection


def listener(family, host):
    sock = socket.socket(family, socket.SOCK_STREAM)
    sock.bind((host, 0))
    sock.listen(1)
    sock.settimeout(1)
    return sock


def accepted(sock):
    try:
        conn, _ = sock.accept()
    except TimeoutError:
        return False
    conn.close()
    return True


class IPv4OnlyTest(unittest.TestCase):
    def test_a_dual_stack_name_connects_over_ipv4(self):
        server = listener(socket.AF_INET, "127.0.0.1")
        with server, ipv4_connection(("localhost", server.getsockname()[1]), timeout=1) as client:
            self.assertEqual(client.family, socket.AF_INET)
            self.assertEqual(client.getpeername()[0], "127.0.0.1")

    def test_the_sens_connection_never_reaches_an_ipv6_only_endpoint(self):
        try:
            server = listener(socket.AF_INET6, "::1")
        except OSError:
            self.skipTest("no IPv6 loopback")
        with server:
            conn = IPv4HTTPSConnection("localhost", server.getsockname()[1], timeout=1)
            with self.assertRaises(OSError):
                conn.connect()
            self.assertFalse(accepted(server))

    def test_the_sens_connection_reaches_an_ipv4_endpoint(self):
        server = listener(socket.AF_INET, "127.0.0.1")
        with server:
            conn = IPv4HTTPSConnection("localhost", server.getsockname()[1], timeout=1)
            seen = []
            reached = threading.Thread(target=lambda: seen.append(accepted(server)))
            reached.start()
            with self.assertRaises(OSError):
                conn.connect()
            reached.join()
            self.assertEqual(seen, [True])


if __name__ == "__main__":
    unittest.main()
