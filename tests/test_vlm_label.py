"""The volume label needs a volume and both averages; missing data must not read as thin."""
from etl.derive_v2 import _tw_vlm_rule_desc


def test_missing_data_gives_no_label():
    assert _tw_vlm_rule_desc(0, 0, 0, 153_000_000, None, None, 0, 0) is None      # no averages
    assert _tw_vlm_rule_desc(0, 0, 0, None, 90_000, 89_000, 0, 0) is None          # no volume


def test_light_volume_is_still_labelled():
    assert _tw_vlm_rule_desc(0, 0.4, 0, 400, 1000, 1000, 0, 0) == "5"
