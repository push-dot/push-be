import pytest

from app.rag.fusion import RRF_K, reciprocal_rank_fusion


def order(fused):
    return [key for key, _score in fused]


def test_a_key_in_both_rankings_beats_the_top_of_one_ranking():
    fused = reciprocal_rank_fusion([["a", "b", "c"], ["c", "d"]])
    assert order(fused) == ["c", "a", "b", "d"]


def test_only_ranks_count_not_the_scale_of_the_source_scores():
    dense_scores = {"a": 0.91, "b": 0.90, "c": 0.89}
    keyword_scores = {"c": 0.35, "d": 0.31}
    dense = sorted(dense_scores, key=dense_scores.get, reverse=True)
    keyword = sorted(keyword_scores, key=keyword_scores.get, reverse=True)
    rescaled = sorted(keyword_scores, key=lambda key: keyword_scores[key] * 100, reverse=True)
    assert order(reciprocal_rank_fusion([dense, keyword])) == order(
        reciprocal_rank_fusion([dense, rescaled]))


def test_score_is_the_sum_of_one_over_k_plus_rank():
    fused = dict(reciprocal_rank_fusion([["a", "b"], ["b"]]))
    assert fused["a"] == pytest.approx(1 / (RRF_K + 1))
    assert fused["b"] == pytest.approx(1 / (RRF_K + 2) + 1 / (RRF_K + 1))


def test_ties_keep_the_first_ranking_first_and_empty_input_is_empty():
    assert order(reciprocal_rank_fusion([["a"], ["b"]])) == ["a", "b"]
    assert reciprocal_rank_fusion([[], []]) == []
