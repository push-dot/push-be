from app.api.schemas import OpInputReq


def test_handover_done_flag_is_accepted_by_the_input_route_schema():
    assert OpInputReq.model_validate({"fields": {"done": True}}).fields == {"done": True}


def test_text_answers_still_validate():
    assert OpInputReq.model_validate({"fields": {"title": "x"}}).fields == {"title": "x"}
