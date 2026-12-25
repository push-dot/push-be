"""A try we lost costs the person nothing: the statement that takes its job back also empties its turn row."""

from __future__ import annotations


def emptying_turn_rows(moved: str, jobs: str, rows: str, only: str = "") -> str:
    """`moved` changes ai_jobs rows and returns them. In the same statement, the turn row of each job it changed
    (and that `only` picks) is emptied, and its reservation_gen moves on, which marks the lost try's writes as old.
    `jobs` and `rows` name two array parameters: job ids and their turn row ids, in the same order."""
    return (
        f"WITH moved AS ({moved}), emptied AS ("
        "UPDATE ai_usage SET input_tokens = 0, output_tokens = 0, cost_micro_credits = 0, status = 'RELEASED', "
        f"reservation_gen = reservation_gen + 1 FROM unnest({jobs}::uuid[], {rows}::uuid[]) AS turn(job_id, row_id) "
        f"WHERE ai_usage.id = turn.row_id AND turn.job_id IN (SELECT id FROM moved{only})) "
        "SELECT * FROM moved"
    )
