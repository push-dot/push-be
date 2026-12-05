import pytest

from app.rag.fusion import RRF_K, reciprocal_rank_fusion


def order(fused):
    return [key for key, _score in fused]


def test_a_key_in_both_rankings_beats_the_top_of_one_ranking():
    fused = reciprocal_rank_fusion([["a", "b", "c"], ["c", "d"]])
    assert order(fused) == ["c", "a", "b", "d"]


def test_score_is_the_sum_of_one_over_k_plus_rank():
    fused = dict(reciprocal_rank_fusion([["a", "b"], ["b"]]))
    assert fused["a"] == pytest.approx(1 / (RRF_K + 1))
    assert fused["b"] == pytest.approx(1 / (RRF_K + 2) + 1 / (RRF_K + 1))


def test_a_repeated_key_counts_only_at_its_first_rank_in_that_ranking():
    fused = dict(reciprocal_rank_fusion([["a", "b", "a"], ["b"]]))
    assert fused["a"] == pytest.approx(1 / (RRF_K + 1))
    assert fused["b"] == pytest.approx(1 / (RRF_K + 2) + 1 / (RRF_K + 1))


def test_a_repeated_key_cannot_outrank_a_key_found_by_two_rankings():
    assert order(reciprocal_rank_fusion([["a", "a", "a"], ["b"], ["b"]])) == ["b", "a"]


def test_a_key_in_only_one_ranking_still_appears():
    assert order(reciprocal_rank_fusion([["a", "b"], []])) == ["a", "b"]
    assert order(reciprocal_rank_fusion([[], ["x"]])) == ["x"]


def test_ties_keep_the_earlier_ranking_first():
    assert order(reciprocal_rank_fusion([["a"], ["b"]])) == ["a", "b"]
    assert order(reciprocal_rank_fusion([["b"], ["a"]])) == ["b", "a"]


def test_empty_input_is_empty():
    assert reciprocal_rank_fusion([]) == []
    assert reciprocal_rank_fusion([[], []]) == []


def test_three_rankings_add_up():
    assert order(reciprocal_rank_fusion([["a", "b"], ["b", "c"], ["b", "a"]])) == ["b", "a", "c"]


def test_a_larger_k_flattens_the_gap_between_ranks():
    small = dict(reciprocal_rank_fusion([["a", "b"]], k=1))
    large = dict(reciprocal_rank_fusion([["a", "b"]], k=1000))
    assert small["a"] / small["b"] > large["a"] / large["b"]
    assert small["a"] == pytest.approx(1 / 2)


@pytest.mark.parametrize("k", [0, -1, -60])
def test_a_non_positive_k_is_refused(k):
    with pytest.raises(ValueError, match="k must be positive"):
        reciprocal_rank_fusion([["a"]], k=k)
