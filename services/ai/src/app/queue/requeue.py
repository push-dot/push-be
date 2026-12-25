"""A try we lost costs the person nothing: the statement that takes its job back also empties what the try wrote."""

from __future__ import annotations


def emptying_usage_rows(moved: str, only: str = "") -> str:
    """`moved` changes ai_jobs rows and returns their ids. In the same statement, every usage row of each chat job
    it changed (and that `only` picks) is emptied, and its reservation_gen moves on, which marks the lost try's
    writes as old. A cloud browser row stays: its session can live on into the next try, which writes it anew."""
    return (
        f"WITH moved AS ({moved}), emptied AS ("
        "UPDATE ai_usage SET input_tokens = 0, output_tokens = 0, cost_micro_credits = 0, status = 'RELEASED', "
        "reservation_gen = reservation_gen + 1 WHERE source IS DISTINCT FROM 'browser' AND job_id IN ("
        f"SELECT moved.id FROM moved JOIN ai_jobs AS job ON job.id = moved.id WHERE job.type = 'chat'{only})) "
        "SELECT * FROM moved"
    )
