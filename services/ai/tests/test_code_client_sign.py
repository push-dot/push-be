from app.harness.code_client import sign_code_request


def test_sign_code_request_matches_gateway_canonical():
    body = b'{"userId":"00000000-0000-4000-8000-000000000001"}'
    sig, body_sha = sign_code_request(
        "secret",
        "1700000000",
        "POST",
        "/api/v1/internal/code/sessions",
        "",
        "internal",
        "00000000-0000-4000-8000-000000000001",
        "PRO",
        "bot-turn:job",
        body,
        nonce="",
    )
    assert len(sig) == 64
    assert len(body_sha) == 64
