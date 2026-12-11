from unittest import mock

import etl.derive_live_advice as dla


def test_live_check_skipped_when_market_closed():
    with mock.patch("etl.market_date.is_market_open", return_value=False), \
         mock.patch.object(dla, "run_live_check") as rc:
        assert dla.run_live_check_safe() == {"skipped": "market_closed"}
        rc.assert_not_called()
