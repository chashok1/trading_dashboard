from etl.sector_gate import sector_gate, cash_plan


def _run(n_held_max, n_cands, cap=5, tgt_pct=20.0, rank=None):
    value = 100000.0
    hold, info, caps, sizes = {}, {}, {}, {}
    for i in range(10):
        s = f"S{i}"
        hold[s] = {"value": 3000.0 if i < n_held_max else 1000.0}
        info[s] = {"sector": "Tech"}; caps[s] = 3000.0; sizes[s] = {"min": 1000.0, "max": 3000.0, "unit": 1000.0}
    cands = {f"S{i}" for i in range(n_held_max, n_held_max + n_cands)}
    return sector_gate({"sector": {"Tech": tgt_pct}}, value, hold, info, caps, sizes, {"unit": 1000.0}, cands, {}, {"cap": cap}, rank or {}, 50.0)


def test_room_blocks_when_sector_full():
    # 5 at max (15k) + 5 at min (5k) = 20k = target: nothing fits
    g = _run(5, 2)
    assert all(v["state"] == "wait" for v in g["rows"].values())
    assert g["sectors"]["Tech"]["full"]


def test_count_cap_blocks_even_with_room():
    # 5 at max already; target big enough -> still blocked from a 6th max
    g = _run(5, 1, tgt_pct=40.0)
    # the candidate goes 1k -> 2k: not max yet, so allowed
    assert g["rows"]["S5"]["state"] == "ok"
    g2 = _run(5, 1, tgt_pct=40.0, cap=5)
    assert g2["sectors"]["Tech"]["at_max"] == 5


def test_top_of_waiting_list_gets_the_room():
    g = _run(2, 3, tgt_pct=14.0, rank={"S4": 1, "S3": 2, "S2": 3})   # 2 at max (6k)+8 at min (8k)=14k: full; none fit
    assert g["rows"]["S4"]["pos"] == 1


def test_cash_plan_refill():
    c = cash_plan(2000.0, 10000.0, 1500.0, 1000.0, {"buffer_units": 2})
    assert c["buffer"] == 2000.0 and c["refill"] == 1500.0


def test_cap_is_half_the_sectors_stocks():
    # 4 stocks, cap 5 -> at most 2 at Max: with 2 already at Max, a third cannot reach Max
    value = 100000.0
    hold = {f"S{i}": {"value": 3000.0 if i < 2 else 1000.0} for i in range(4)}
    info = {s: {"sector": "Tech"} for s in hold}
    caps = {s: 3000.0 for s in hold}
    sizes = {s: {"min": 1000.0, "max": 3000.0, "unit": 2000.0} for s in hold}
    g = sector_gate({"sector": {"Tech": 40.0}}, value, hold, info, caps, sizes, {"unit": 2000.0}, {"S2"}, {}, {"cap": 5}, {}, 50.0)
    assert g["rows"]["S2"]["state"] == "wait" and g["sectors"]["Tech"]["cap"] == 2


def test_account_cash_plan():
    c = cash_plan(20000.0, 5000.0, 0.0, 1000.0, {"buffer_units": 2}, 20000.0)
    assert c["buffer"] == 2000.0 and c["fund_target"] == 18000.0 and c["move_in"] == 13000.0 and c["refill"] == 0.0
