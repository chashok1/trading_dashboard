"""Holdings valued at the latest price (etl/position_value.py). Pure: no DB."""
import pytest

from etl.position_value import revalue


def test_value_follows_the_price_move():
    value, price = revalue(28374.0, 94.58, 94.915)
    assert value == pytest.approx(28374.0 * 94.915 / 94.58)
    assert price == 94.915


def test_scaling_keeps_the_brokers_multiplier():
    # one contract worth price x 100: the multiplier stays
    assert revalue(250.0, 2.5, 3.0)[0] == pytest.approx(300.0)


@pytest.mark.parametrize("file_price,quote", [(None, 10.0), (10.0, None), (0.0, 10.0), (10.0, 0.0)])
def test_missing_price_keeps_the_file_value(file_price, quote):
    assert revalue(500.0, file_price, quote)[0] == 500.0


@pytest.mark.parametrize("quote", [4.9, 20.1, 500.0])
def test_price_more_than_2x_apart_keeps_the_file_value(quote):
    assert revalue(500.0, 10.0, quote) == (500.0, 10.0)


def test_no_value_is_zero():
    assert revalue(None, None, None) == (0.0, None)
