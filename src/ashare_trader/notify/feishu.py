"""Feishu custom bot webhook notifier with HMAC-SHA256 signing and clean structured card layout."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
from typing import Any

import requests

from ashare_trader.execution.signal_runner import compute_entry_guidance
from ashare_trader.models import Asset, DataHealthRecord, Position, TradeInstruction

DEFAULT_DASHBOARD_URL = ""


class FeishuNotifier:
    """Sends structured, high-readability interactive cards to a Feishu group custom bot webhook."""

    def __init__(
        self,
        webhook_url: str | None = None,
        secret: str | None = None,
        dashboard_url: str | None = None,
    ) -> None:
        self.webhook_url = (webhook_url or os.getenv("FEISHU_WEBHOOK_URL", "")).strip()
        self.secret = (secret if secret is not None else os.getenv("FEISHU_SECRET", "")).strip()
        self.dashboard_url = (dashboard_url or os.getenv("DASHBOARD_URL", DEFAULT_DASHBOARD_URL)).strip()

    @property
    def is_configured(self) -> bool:
        return bool(self.webhook_url)

    @staticmethod
    def generate_sign(timestamp: str, secret: str) -> str:
        """Compute Feishu webhook HMAC-SHA256 base64 signature."""
        string_to_sign = f"{timestamp}\n{secret}"
        hmac_code = hmac.new(string_to_sign.encode("utf-8"), digestmod=hashlib.sha256).digest()
        return base64.b64encode(hmac_code).decode("utf-8")

    def build_signal_card(
        self,
        instructions: list[TradeInstruction],
        positions: dict[str, Position],
        latest_prices: dict[str, float],
        asset_map: dict[str, Asset],
        health_records: list[DataHealthRecord] | None = None,
        run_mode: str = "intraday",
    ) -> dict[str, Any]:
        """Build a clean, structured Feishu interactive card using native column_set and semantic colors."""
        signal_date = instructions[0].signal_date.isoformat() if instructions else "N/A"
        mode_label = "14:35 尾盘" if run_mode == "intraday" else "16:30 收盘"

        has_action = any(ins.action in ("BUY", "SELL") for ins in instructions)
        failed_health = [h for h in (health_records or []) if h.status == "failed"]
        header_color = "red" if failed_health else ("orange" if has_action else "indigo")

        safe_weight = 0.0
        risky_weight = 0.0
        for ins in instructions:
            asset = asset_map.get(ins.symbol)
            if asset and asset.category == "cash":
                safe_weight += ins.target_weight
            else:
                risky_weight += ins.target_weight

        if health_records:
            ok_cnt = sum(1 for h in health_records if h.status == "ok")
            deg_cnt = sum(1 for h in health_records if h.status == "degraded")
            fail_cnt = len(failed_health)
            total_cnt = len(health_records)
            if fail_cnt > 0:
                health_val = f"<font color='red'>{fail_cnt} 异常</font>"
            elif deg_cnt > 0:
                health_val = f"<font color='orange'>备源 {deg_cnt}/{total_cnt}</font>"
            else:
                health_val = f"<font color='green'>{ok_cnt}/{total_cnt}</font>"
        else:
            health_val = "<font color='green'>正常</font>"

        elements: list[dict[str, Any]] = [
            {
                "tag": "column_set",
                "flex_mode": "trisect",
                "background_style": "grey",
                "horizontal_spacing": "default",
                "columns": [
                    {
                        "tag": "column",
                        "width": "weighted",
                        "weight": 1,
                        "vertical_align": "center",
                        "elements": [
                            {
                                "tag": "markdown",
                                "content": f"<font color='grey'>风险仓位</font>\n**{risky_weight:.0%}**",
                            }
                        ],
                    },
                    {
                        "tag": "column",
                        "width": "weighted",
                        "weight": 1,
                        "vertical_align": "center",
                        "elements": [
                            {
                                "tag": "markdown",
                                "content": f"<font color='grey'>货币避险</font>\n**{safe_weight:.0%}**",
                            }
                        ],
                    },
                    {
                        "tag": "column",
                        "width": "weighted",
                        "weight": 1,
                        "vertical_align": "center",
                        "elements": [
                            {
                                "tag": "markdown",
                                "content": f"<font color='grey'>数据状态</font>\n**{health_val}**",
                            }
                        ],
                    },
                ],
            },
            {"tag": "hr"},
        ]

        sorted_ins = sorted(
            instructions,
            key=lambda x: (
                1 if (asset_map.get(x.symbol) and asset_map[x.symbol].category == "cash") else 0,
                -x.target_weight,
            ),
        )

        if not sorted_ins:
            elements.append({"tag": "markdown", "content": "今日无调仓指令。"})
        else:
            for idx, ins in enumerate(sorted_ins):
                asset = asset_map.get(ins.symbol)
                name = asset.name if asset else ins.symbol
                is_safe = bool(asset and asset.category == "cash")
                guide = compute_entry_guidance(ins.action, ins.ref_price, ins.stop_loss_price, is_safe_haven=is_safe)

                color = {"BUY": "red", "SELL": "green", "HOLD": "blue"}.get(ins.action, "grey")
                if is_safe and ins.action == "HOLD":
                    color = "grey"

                ref_str = f"{ins.ref_price:.3f}" if ins.ref_price else "—"
                sh_str = f"建议 {ins.suggested_shares:,} 份" if ins.suggested_shares > 0 else "—"

                elements.append(
                    {
                        "tag": "column_set",
                        "flex_mode": "none",
                        "background_style": "default",
                        "columns": [
                            {
                                "tag": "column",
                                "width": "weighted",
                                "weight": 3,
                                "vertical_align": "center",
                                "elements": [
                                    {
                                        "tag": "markdown",
                                        "content": (
                                            f"**{name}** <font color='grey'>{ins.symbol}</font>\n"
                                            f"<font color='{color}'>**{guide['action_label']}**</font>"
                                        ),
                                    }
                                ],
                            },
                            {
                                "tag": "column",
                                "width": "weighted",
                                "weight": 2,
                                "vertical_align": "center",
                                "elements": [
                                    {
                                        "tag": "markdown",
                                        "text_align": "right",
                                        "content": f"**{ins.target_weight:.1%}**\n<font color='grey'>{sh_str}</font>",
                                    }
                                ],
                            },
                        ],
                    }
                )

                elements.append(
                    {
                        "tag": "markdown",
                        "content": f"<font color='grey'>现价</font> `{ref_str}` · {guide['guidance']}",
                    }
                )

                if idx < len(sorted_ins) - 1:
                    elements.append({"tag": "hr"})

        stop_lines: list[str] = []
        for sym, pos in positions.items():
            if pos.shares <= 0:
                continue
            asset = asset_map.get(sym)
            label = f"{asset.name}({sym})" if asset else sym
            px = latest_prices.get(sym, pos.avg_cost)
            pnl_pct = (px / pos.avg_cost - 1.0) if pos.avg_cost > 0 else 0.0
            if pos.stop_loss_price and px > 0:
                cushion = px / pos.stop_loss_price - 1.0
                stop_lines.append(
                    f"• **{label}** {pos.shares:,}份 · 现价 `{px:.3f}` ({pnl_pct:+.1%}) · "
                    f"止损 `{pos.stop_loss_price:.3f}` ({cushion:+.1%})"
                )
            else:
                stop_lines.append(f"• **{label}** {pos.shares:,}份 · 现价 `{px:.3f}` ({pnl_pct:+.1%})")

        if stop_lines:
            elements.append({"tag": "hr"})
            elements.append({"tag": "markdown", "content": "**持仓止损**\n" + "\n".join(stop_lines)})

        elements.append({"tag": "hr"})
        if self.dashboard_url:
            elements.append(
                {
                    "tag": "action",
                    "actions": [
                        {
                            "tag": "button",
                            "text": {"tag": "plain_text", "content": "查看个人份数 & 记账"},
                            "type": "primary",
                            "url": self.dashboard_url,
                        }
                    ],
                }
            )

        elements.append(
            {
                "tag": "note",
                "elements": [
                    {
                        "tag": "plain_text",
                        "content": "TrendATR 模型 · 以上份数按 10 万基准计算，登录终端自动按本人资产换算",
                    }
                ],
            }
        )

        return {
            "msg_type": "interactive",
            "card": {
                "config": {"wide_screen_mode": True},
                "header": {
                    "title": {"tag": "plain_text", "content": "AShareTrader · 每日信号"},
                    "subtitle": {"tag": "plain_text", "content": f"{signal_date} · {mode_label} · 10万基准"},
                    "template": header_color,
                },
                "elements": elements,
            },
        }

    def send_card(self, card_payload: dict[str, Any], timeout: int = 10) -> dict[str, Any]:
        """POST interactive card payload to Feishu webhook."""
        if not self.is_configured:
            raise ValueError("FEISHU_WEBHOOK_URL is not configured.")
        body = dict(card_payload)
        if self.secret:
            ts = str(int(time.time()))
            body["timestamp"] = ts
            body["sign"] = self.generate_sign(ts, self.secret)
        resp = requests.post(self.webhook_url, json=body, timeout=timeout)
        resp.raise_for_status()
        data = resp.json()
        if data.get("code", 0) != 0 and data.get("StatusCode", 0) != 0:
            raise RuntimeError(f"Feishu webhook error: {data}")
        return data


class FeishuAppClient:
    """Feishu Enterprise Self-Built App client for 1-on-1 DM interactive cards (Card JSON 2.0)."""

    TOKEN_URL = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal"
    SEND_MSG_URL = "https://open.feishu.cn/open-apis/im/v1/messages"

    def __init__(
        self,
        app_id: str | None = None,
        app_secret: str | None = None,
        dashboard_url: str | None = None,
    ) -> None:
        self.app_id = (app_id or os.getenv("FEISHU_APP_ID", "")).strip()
        self.app_secret = (app_secret if app_secret is not None else os.getenv("FEISHU_APP_SECRET", "")).strip()
        self.dashboard_url = (dashboard_url or os.getenv("DASHBOARD_URL", DEFAULT_DASHBOARD_URL)).strip()
        self._token: str = ""
        self._token_expires_at: float = 0.0

    @property
    def is_configured(self) -> bool:
        return bool(self.app_id and self.app_secret)

    def get_tenant_access_token(self, timeout: int = 10) -> str:
        """Fetch and cache Feishu tenant_access_token."""
        if not self.is_configured:
            raise ValueError("FEISHU_APP_ID / FEISHU_APP_SECRET is not configured.")
        now = time.time()
        if self._token and now < self._token_expires_at - 60:
            return self._token
        resp = requests.post(
            self.TOKEN_URL,
            json={"app_id": self.app_id, "app_secret": self.app_secret},
            timeout=timeout,
        )
        resp.raise_for_status()
        data = resp.json()
        if data.get("code", 0) != 0:
            raise RuntimeError(f"Feishu tenant_access_token error: {data}")
        self._token = str(data["tenant_access_token"])
        self._token_expires_at = now + int(data.get("expire", 7200))
        return self._token

    def send_card_to_user(self, open_id: str, card: dict[str, Any], timeout: int = 10) -> dict[str, Any]:
        """Send an interactive Card JSON 2.0 message directly to a user's Feishu DM by open_id."""
        token = self.get_tenant_access_token(timeout=timeout)
        resp = requests.post(
            self.SEND_MSG_URL,
            params={"receive_id_type": "open_id"},
            headers={"Authorization": f"Bearer {token}"},
            json={
                "receive_id": open_id.strip(),
                "msg_type": "interactive",
                "content": json.dumps(card, ensure_ascii=False),
            },
            timeout=timeout,
        )
        resp.raise_for_status()
        data = resp.json()
        if data.get("code", 0) != 0:
            raise RuntimeError(f"Feishu send_card_to_user error: {data}")
        return data

    def build_personal_signal_card(
        self,
        display_name: str,
        total_equity: float,
        instructions: list[TradeInstruction],
        positions: dict[str, Position],
        latest_prices: dict[str, float],
        asset_map: dict[str, Asset],
        health_records: list[DataHealthRecord] | None = None,
        run_mode: str = "intraday",
    ) -> dict[str, Any]:
        """Build a Card JSON 2.0 personalized signal DM with an embedded quick-trade form."""
        signal_date = instructions[0].signal_date.isoformat() if instructions else "N/A"
        mode_label = "14:35 尾盘" if run_mode == "intraday" else "16:30 收盘"

        has_action = any(ins.action in ("BUY", "SELL") for ins in instructions)
        failed_health = [h for h in (health_records or []) if h.status == "failed"]
        header_color = "red" if failed_health else ("orange" if has_action else "indigo")

        safe_weight = 0.0
        risky_weight = 0.0
        for ins in instructions:
            asset = asset_map.get(ins.symbol)
            if asset and asset.category == "cash":
                safe_weight += ins.target_weight
            else:
                risky_weight += ins.target_weight

        if health_records:
            ok_cnt = sum(1 for h in health_records if h.status == "ok")
            deg_cnt = sum(1 for h in health_records if h.status == "degraded")
            fail_cnt = len(failed_health)
            total_cnt = len(health_records)
            if fail_cnt > 0:
                health_val = f"<font color='red'>{fail_cnt} 异常</font>"
            elif deg_cnt > 0:
                health_val = f"<font color='orange'>备源 {deg_cnt}/{total_cnt}</font>"
            else:
                health_val = f"<font color='green'>{ok_cnt}/{total_cnt}</font>"
        else:
            health_val = "<font color='green'>正常</font>"

        elements: list[dict[str, Any]] = [
            {
                "tag": "column_set",
                "flex_mode": "trisect",
                "background_style": "grey",
                "horizontal_spacing": "default",
                "columns": [
                    {
                        "tag": "column",
                        "width": "weighted",
                        "weight": 1,
                        "vertical_align": "center",
                        "elements": [
                            {
                                "tag": "markdown",
                                "content": f"<font color='grey'>风险仓位</font>\n**{risky_weight:.0%}**",
                            }
                        ],
                    },
                    {
                        "tag": "column",
                        "width": "weighted",
                        "weight": 1,
                        "vertical_align": "center",
                        "elements": [
                            {
                                "tag": "markdown",
                                "content": f"<font color='grey'>货币避险</font>\n**{safe_weight:.0%}**",
                            }
                        ],
                    },
                    {
                        "tag": "column",
                        "width": "weighted",
                        "weight": 1,
                        "vertical_align": "center",
                        "elements": [
                            {
                                "tag": "markdown",
                                "content": f"<font color='grey'>数据状态</font>\n**{health_val}**",
                            }
                        ],
                    },
                ],
            },
            {"tag": "hr"},
        ]

        sorted_ins = sorted(
            instructions,
            key=lambda x: (
                0 if x.action in ("BUY", "SELL") else 1,
                1 if (asset_map.get(x.symbol) and asset_map[x.symbol].category == "cash") else 0,
                -x.target_weight,
            ),
        )

        if not sorted_ins:
            elements.append({"tag": "markdown", "content": "今日无调仓指令。"})
        else:
            for idx, ins in enumerate(sorted_ins):
                asset = asset_map.get(ins.symbol)
                name = asset.name if asset else ins.symbol
                is_safe = bool(asset and asset.category == "cash")
                guide = compute_entry_guidance(ins.action, ins.ref_price, ins.stop_loss_price, is_safe_haven=is_safe)

                color = {"BUY": "red", "SELL": "green", "HOLD": "blue"}.get(ins.action, "grey")
                if is_safe and ins.action == "HOLD":
                    color = "grey"

                ref_str = f"{ins.ref_price:.3f}" if ins.ref_price else "—"
                sh_str = f"建议 {ins.suggested_shares:,} 份" if ins.suggested_shares > 0 else "无需操作"

                elements.append(
                    {
                        "tag": "column_set",
                        "flex_mode": "none",
                        "background_style": "default",
                        "columns": [
                            {
                                "tag": "column",
                                "width": "weighted",
                                "weight": 3,
                                "vertical_align": "center",
                                "elements": [
                                    {
                                        "tag": "markdown",
                                        "content": (
                                            f"**{name}** <font color='grey'>{ins.symbol}</font>\n"
                                            f"<font color='{color}'>**{guide['action_label']}**</font>"
                                        ),
                                    }
                                ],
                            },
                            {
                                "tag": "column",
                                "width": "weighted",
                                "weight": 2,
                                "vertical_align": "center",
                                "elements": [
                                    {
                                        "tag": "markdown",
                                        "text_align": "right",
                                        "content": f"**{ins.target_weight:.1%}**\n<font color='grey'>{sh_str}</font>",
                                    }
                                ],
                            },
                        ],
                    }
                )
                elements.append(
                    {
                        "tag": "markdown",
                        "content": f"<font color='grey'>现价</font> `{ref_str}` · {guide['guidance']}",
                    }
                )
                if idx < len(sorted_ins) - 1:
                    elements.append({"tag": "hr"})

        stop_lines: list[str] = []
        for sym, pos in positions.items():
            if pos.shares <= 0:
                continue
            asset = asset_map.get(sym)
            label = f"{asset.name}({sym})" if asset else sym
            px = latest_prices.get(sym, pos.avg_cost)
            pnl_pct = (px / pos.avg_cost - 1.0) if pos.avg_cost > 0 else 0.0
            if pos.stop_loss_price and px > 0:
                cushion = px / pos.stop_loss_price - 1.0
                stop_lines.append(
                    f"• **{label}** {pos.shares:,}份 · 现价 `{px:.3f}` ({pnl_pct:+.1%}) · "
                    f"止损 `{pos.stop_loss_price:.3f}` ({cushion:+.1%})"
                )
            else:
                stop_lines.append(f"• **{label}** {pos.shares:,}份 · 现价 `{px:.3f}` ({pnl_pct:+.1%})")

        if stop_lines:
            elements.append({"tag": "hr"})
            elements.append({"tag": "markdown", "content": "**我的持仓与止损**\n" + "\n".join(stop_lines)})

        # Embedded quick-trade form (Card JSON 2.0 root-level form container)
        primary = next((ins for ins in sorted_ins if ins.action in ("BUY", "SELL")), sorted_ins[0] if sorted_ins else None)
        symbol_options = [
            {"text": {"tag": "plain_text", "content": f"{a.name} ({a.symbol})"}, "value": a.symbol}
            for a in asset_map.values()
        ]
        default_sym = primary.symbol if primary and primary.symbol in asset_map else (next(iter(asset_map.keys()), "510300"))
        default_side = primary.action if primary and primary.action in ("BUY", "SELL") else "BUY"
        default_price = f"{primary.ref_price:.3f}" if (primary and primary.ref_price) else ""
        default_shares = str(primary.suggested_shares) if (primary and primary.suggested_shares > 0) else ""

        elements.append({"tag": "hr"})
        elements.append({"tag": "markdown", "content": "**快捷记账** <font color='grey'>成交后直接填表提交，自动更新个人账本</font>"})
        form_elements: list[dict[str, Any]] = [
            {
                "tag": "select_static",
                "name": "symbol",
                "width": "fill",
                "required": True,
                "placeholder": {"tag": "plain_text", "content": "选择标的"},
                "initial_option": default_sym,
                "options": symbol_options,
            },
            {
                "tag": "select_static",
                "name": "side",
                "width": "fill",
                "required": True,
                "placeholder": {"tag": "plain_text", "content": "交易方向"},
                "initial_option": default_side,
                "options": [
                    {"text": {"tag": "plain_text", "content": "买入 (BUY)"}, "value": "BUY"},
                    {"text": {"tag": "plain_text", "content": "卖出 (SELL)"}, "value": "SELL"},
                    {"text": {"tag": "plain_text", "content": "入金 (DEPOSIT)"}, "value": "DEPOSIT"},
                    {"text": {"tag": "plain_text", "content": "出金 (WITHDRAW)"}, "value": "WITHDRAW"},
                ],
            },
            {
                "tag": "input",
                "name": "price",
                "width": "fill",
                "required": True,
                "label": {"tag": "plain_text", "content": "成交价 / 出入金额"},
                "placeholder": {"tag": "plain_text", "content": "例如 4.125（出入金填总金额）"},
                "default_value": default_price,
            },
            {
                "tag": "input",
                "name": "shares",
                "width": "fill",
                "required": False,
                "label": {"tag": "plain_text", "content": "成交份数（出入金可留空）"},
                "placeholder": {"tag": "plain_text", "content": "例如 2000"},
                "default_value": default_shares,
            },
            {
                "tag": "date_picker",
                "name": "trade_date",
                "width": "fill",
                "required": False,
                "placeholder": {"tag": "plain_text", "content": "成交日期（默认今日）"},
                **({"initial_date": signal_date} if signal_date != "N/A" else {}),
            },
            {
                "tag": "button",
                "name": "submit_trade",
                "text": {"tag": "plain_text", "content": "提交记账"},
                "type": "primary",
                "width": "fill",
                "form_action_type": "submit",
                "behaviors": [{"type": "callback", "value": {"action": "record_trade"}}],
            },
        ]
        elements.append(
            {
                "tag": "form",
                "name": "quick_trade_form",
                "direction": "vertical",
                "vertical_spacing": "8px",
                "elements": form_elements,
            }
        )

        if self.dashboard_url:
            elements.append(
                {
                    "tag": "button",
                    "text": {"tag": "plain_text", "content": "打开 Web 终端查看明细"},
                    "type": "default",
                    "width": "fill",
                    "behaviors": [{"type": "open_url", "default_url": self.dashboard_url}],
                }
            )

        return {
            "schema": "2.0",
            "config": {"update_multi": True},
            "header": {
                "title": {"tag": "plain_text", "content": "AShareTrader · 每日专属信号"},
                "subtitle": {
                    "tag": "plain_text",
                    "content": f"{signal_date} · {mode_label} · {display_name}（总资产 ¥{total_equity:,.0f}）",
                },
                "template": header_color,
            },
            "body": {"elements": elements},
        }

