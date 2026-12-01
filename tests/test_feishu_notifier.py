"""Tests for Feishu webhook signing and interactive card payload generation."""

from datetime import date, datetime, timezone
from unittest.mock import MagicMock, patch

from ashare_trader.models import Asset, DataHealthRecord, Position, TradeInstruction
from ashare_trader.notify.feishu import FeishuAppClient, FeishuNotifier


def test_feishu_hmac_signature_deterministic():
    sig1 = FeishuNotifier.generate_sign("1700000000", "test_secret")
    sig2 = FeishuNotifier.generate_sign("1700000000", "test_secret")
    assert sig1 == sig2
    assert len(sig1) > 20


def test_feishu_card_structure_and_send():
    notifier = FeishuNotifier(webhook_url="https://open.feishu.cn/open-apis/bot/v2/hook/mock", secret="sec")
    instructions = [
        TradeInstruction(
            signal_date=date(2024, 6, 1),
            run_mode="intraday",
            strategy_name="combined",
            symbol="510300",
            action="BUY",
            target_weight=0.5,
            ref_price=3.6,
            stop_loss_price=3.35,
            suggested_shares=13800,
            reason="R2动量领跑",
        )
    ]
    positions = {"518880": Position("518880", 5000, 5.2, 5.5, 5.3)}
    assets = {
        "510300": Asset("510300", "沪深300ETF", "sh", "a_broad"),
        "518880": Asset("518880", "黄金ETF", "sh", "commodity"),
    }
    health = [
        DataHealthRecord(datetime.now(timezone.utc), "510300", date(2024, 6, 1), "akshare", "ok", 80),
    ]
    card = notifier.build_signal_card(instructions, positions, {"518880": 5.45}, assets, health, "intraday")
    assert card["msg_type"] == "interactive"
    assert card["card"]["header"]["template"] == "orange"

    mock_resp = MagicMock()
    mock_resp.json.return_value = {"code": 0, "msg": "success"}
    mock_resp.raise_for_status.return_value = None
    with patch("ashare_trader.notify.feishu.requests.post", return_value=mock_resp) as mock_post:
        res = notifier.send_card(card)
        assert res["code"] == 0
        sent_json = mock_post.call_args.kwargs["json"]
        assert "timestamp" in sent_json and "sign" in sent_json


def test_feishu_app_personal_card_and_dm():
    client = FeishuAppClient(app_id="cli_mock", app_secret="sec_mock", dashboard_url="https://example.com")
    assert client.is_configured

    instructions = [
        TradeInstruction(
            signal_date=date(2024, 6, 1),
            run_mode="intraday",
            strategy_name="combined",
            symbol="510300",
            action="BUY",
            target_weight=0.35,
            ref_price=3.6,
            stop_loss_price=3.35,
            suggested_shares=9700,
            reason="突破20日高点",
        )
    ]
    positions = {"518880": Position("518880", 5000, 5.2, 5.5, 5.3)}
    assets = {
        "510300": Asset("510300", "沪深300ETF", "sh", "a_broad"),
        "518880": Asset("518880", "黄金ETF", "sh", "commodity"),
    }
    card = client.build_personal_signal_card(
        display_name="Alice",
        total_equity=250000.0,
        instructions=instructions,
        positions=positions,
        latest_prices={"510300": 3.6, "518880": 5.45},
        asset_map=assets,
        health_records=None,
        run_mode="intraday",
    )
    assert card["header"]["title"]["content"] == "AShareTrader · 每日信号"
    assert "25万基准" in card["header"]["subtitle"]["content"]
    note_blocks = [e for e in card["elements"] if e.get("tag") == "note"]
    assert len(note_blocks) == 1
    assert note_blocks[0]["elements"][0]["content"] == "TrendATR 模型 · 回复“记账”快捷记账交易"
    action_blocks = [e for e in card["elements"] if e.get("tag") == "action"]
    assert len(action_blocks) == 1
    btn_labels = [b["text"]["content"] for b in action_blocks[0]["actions"]]
    assert "快捷记账" in btn_labels and "查看个人份数 & 记账" in btn_labels

    token_resp = MagicMock()
    token_resp.json.return_value = {"code": 0, "tenant_access_token": "t-mock", "expire": 7200}
    token_resp.raise_for_status.return_value = None

    send_resp = MagicMock()
    send_resp.json.return_value = {"code": 0, "data": {"message_id": "om_123"}}
    send_resp.raise_for_status.return_value = None

    with patch("ashare_trader.notify.feishu.requests.post", side_effect=[token_resp, send_resp]) as mock_post:
        res = client.send_card_to_user("ou_test_user", card)
        assert res["code"] == 0
        assert mock_post.call_count == 2
        send_call = mock_post.call_args_list[1]
        assert send_call.kwargs["params"] == {"receive_id_type": "open_id"}
        assert send_call.kwargs["json"]["receive_id"] == "ou_test_user"

