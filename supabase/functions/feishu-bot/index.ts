// AShareTrader Feishu Enterprise App Bot — Supabase Edge Function (Deno)
// Handles:
//   1. Feishu URL verification challenge
//   2. 1-on-1 DM access approval workflow with 10-min anti-spam cooldown & auto-account creation
//   3. Keyword-routed DM interaction (记账 / 持仓 / 提示)
//   4. Interactive Card JSON 2.0 callbacks (card.action.trigger):
//      - Admin Approve (bind existing OR auto-create account) / Reject
//      - Signal card "快捷记账" CTA button -> sends fresh trade form without overwriting signal card
//      - Quick-trade form submission (BUY auto-attaches signal stop-loss, SELL validates holdings)
//      - Post-trade "继续记一笔" inline button for multi-leg rebalances

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const FEISHU_APP_ID = (Deno.env.get("FEISHU_APP_ID") ?? "").trim();
const FEISHU_APP_SECRET = (Deno.env.get("FEISHU_APP_SECRET") ?? "").trim();
const FEISHU_VERIFICATION_TOKEN = (Deno.env.get("FEISHU_VERIFICATION_TOKEN") ?? "").trim();
const DASHBOARD_URL = (Deno.env.get("DASHBOARD_URL") ?? "").trim();

const PBKDF2_ITERATIONS = 120_000;
const APPROVAL_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes anti-spam cooldown per pending open_id
const AUTO_CREATE_OPTION = "__auto_create__";

const UNIVERSE_OPTIONS = [
  { symbol: "510300", name: "沪深300ETF" },
  { symbol: "159915", name: "创业板ETF" },
  { symbol: "512890", name: "红利低波ETF" },
  { symbol: "513100", name: "纳指ETF" },
  { symbol: "513520", name: "日经ETF" },
  { symbol: "518880", name: "黄金ETF" },
  { symbol: "159985", name: "豆粕ETF" },
  { symbol: "511260", name: "十年国债ETF" },
  { symbol: "511880", name: "银华日利" },
];
const SYMBOL_NAME_MAP = Object.fromEntries(UNIVERSE_OPTIONS.map((u) => [u.symbol, u.name]));

const SEEN_EVENTS = new Set<string>();
let cachedTenantToken = "";
let cachedTokenExp = 0;

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function cnTodayIso(): string {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Byte-for-byte parity with Python auth.py hash_password()
async function hashPasswordPbkdf2(password: string): Promise<string> {
  const saltBytes = crypto.getRandomValues(new Uint8Array(16));
  const saltHex = bytesToHex(saltBytes);
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: enc.encode(saltHex),
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    256,
  );
  const dkHex = bytesToHex(new Uint8Array(derivedBits));
  return `pbkdf2_sha256$${saltHex}$${dkHex}`;
}

function generateTempPassword(len = 8): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const rand = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(rand).map((b) => alphabet[b % alphabet.length]).join("");
}

// --- Supabase PostgREST helpers ---
async function sbFetch(path: string, init: RequestInit = {}): Promise<any> {
  const headers = new Headers(init.headers);
  headers.set("apikey", SUPABASE_SERVICE_ROLE_KEY);
  headers.set("Authorization", `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Supabase REST ${resp.status}: ${txt}`);
  }
  const text = await resp.text();
  return text ? JSON.parse(text) : null;
}

async function findActiveUserByOpenId(openId: string): Promise<any | null> {
  const rows = await sbFetch(
    `app_users?feishu_open_id=eq.${encodeURIComponent(openId)}&is_active=eq.true&limit=1`,
  );
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function listAllUsers(): Promise<any[]> {
  const rows = await sbFetch("app_users?order=created_at.asc");
  return Array.isArray(rows) ? rows : [];
}

async function getLatestSignals(): Promise<any[]> {
  const rows = await sbFetch("daily_signals?order=signal_date.desc,id.desc&limit=20");
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const latestDate = rows[0].signal_date;
  return rows.filter((r: any) => r.signal_date === latestDate);
}

async function getUserAccount(userId: string): Promise<{ user_id: string; initial_capital: number; cash: number }> {
  const rows = await sbFetch(`ledger_account?user_id=eq.${encodeURIComponent(userId)}&limit=1`);
  if (Array.isArray(rows) && rows.length > 0) {
    return {
      user_id: userId,
      initial_capital: Number(rows[0].initial_capital ?? 100000),
      cash: Number(rows[0].cash ?? 100000),
    };
  }
  return { user_id: userId, initial_capital: 100000, cash: 100000 };
}

async function getUserPositions(userId: string): Promise<any[]> {
  const rows = await sbFetch(`ledger_positions?user_id=eq.${encodeURIComponent(userId)}&shares=gt.0`);
  return Array.isArray(rows) ? rows : [];
}

// --- Feishu Open API helpers ---
async function getTenantAccessToken(): Promise<string> {
  const now = Date.now() / 1000;
  if (cachedTenantToken && now < cachedTokenExp - 60) {
    return cachedTenantToken;
  }
  const resp = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: FEISHU_APP_ID, app_secret: FEISHU_APP_SECRET }),
  });
  const data = await resp.json();
  if (data.code !== 0) {
    throw new Error(`Feishu token error: ${JSON.stringify(data)}`);
  }
  cachedTenantToken = data.tenant_access_token;
  cachedTokenExp = now + Number(data.expire ?? 7200);
  return cachedTenantToken;
}

async function sendFeishuMessage(openId: string, msgType: "text" | "interactive", contentObj: unknown): Promise<void> {
  const token = await getTenantAccessToken();
  const resp = await fetch("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      receive_id: openId,
      msg_type: msgType,
      content: JSON.stringify(contentObj),
    }),
  });
  const data = await resp.json();
  if (data.code !== 0) {
    console.error("Feishu send message failed:", JSON.stringify(data));
  }
}

async function fetchFeishuUserName(openId: string): Promise<string> {
  try {
    const token = await getTenantAccessToken();
    const resp = await fetch(
      `https://open.feishu.cn/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const data = await resp.json();
    return data?.data?.user?.name || data?.data?.user?.en_name || "";
  } catch {
    return "";
  }
}

// --- Card JSON 2.0 Builders ---
function buildApprovalCard(
  applicantOpenId: string,
  applicantName: string,
  messageText: string,
  users: any[],
): Record<string, unknown> {
  const unbound = users.filter((u) => !u.feishu_open_id);
  const candidates = unbound.length > 0 ? unbound : users;
  const options = [
    ...candidates.map((u) => ({
      text: { tag: "plain_text", content: `${u.display_name} (${u.user_id})${u.feishu_open_id ? " · 已绑" : ""}` },
      value: u.user_id,
    })),
    {
      text: { tag: "plain_text", content: "自动新建普通账号（10万初始本金）" },
      value: AUTO_CREATE_OPTION,
    },
  ];
  const defaultUid = unbound.length > 0 ? unbound[0].user_id : AUTO_CREATE_OPTION;

  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: "AShareTrader · 新成员访问审批" },
      subtitle: { tag: "plain_text", content: "未授权飞书用户尝试私聊机器人" },
      template: "orange",
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content:
            `**申请人**：${applicantName || "未获取昵称"}\n` +
            `**Open ID**：\`${applicantOpenId}\`\n` +
            `**留言**：${messageText || "（空）"}`,
        },
        { tag: "hr" },
        {
          tag: "form",
          name: "approval_form",
          direction: "vertical",
          vertical_spacing: "8px",
          elements: [
            {
              tag: "select_static",
              name: "bind_user_id",
              width: "fill",
              required: true,
              placeholder: { tag: "plain_text", content: "选择已有账号或自动新建" },
              initial_option: defaultUid,
              options,
            },
            {
              tag: "button",
              name: "approve_btn",
              text: { tag: "plain_text", content: "批准并绑定" },
              type: "primary",
              width: "fill",
              form_action_type: "submit",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    action: "approve_access",
                    applicant_open_id: applicantOpenId,
                    applicant_name: applicantName,
                  },
                },
              ],
            },
          ],
        },
        {
          tag: "button",
          text: { tag: "plain_text", content: "拒绝申请" },
          type: "danger",
          width: "fill",
          behaviors: [
            {
              type: "callback",
              value: {
                action: "reject_access",
                applicant_open_id: applicantOpenId,
                applicant_name: applicantName,
              },
            },
          ],
        },
      ],
    },
  };
}

function buildStatusCard(
  title: string,
  subtitle: string,
  bodyMd: string,
  template: string,
  includeContinueTradeBtn = false,
): Record<string, unknown> {
  const elements: any[] = [{ tag: "markdown", content: bodyMd }];
  if (includeContinueTradeBtn) {
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: "继续记一笔" },
      type: "primary",
      width: "fill",
      behaviors: [{ type: "callback", value: { action: "open_quick_trade_inline" } }],
    });
  }
  if (DASHBOARD_URL) {
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: "打开 Web 终端" },
      type: "default",
      width: "fill",
      behaviors: [{ type: "open_url", default_url: DASHBOARD_URL }],
    });
  }
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: title },
      subtitle: { tag: "plain_text", content: subtitle },
      template,
    },
    body: { elements },
  };
}

function buildHoldingsCard(
  user: any,
  account: { cash: number; initial_capital: number },
  positions: any[],
  latestSignals: any[],
): Record<string, unknown> {
  const refPriceMap = new Map<string, number>();
  for (const s of latestSignals) {
    if (s.symbol && s.ref_price) refPriceMap.set(s.symbol, Number(s.ref_price));
  }

  let mktVal = 0;
  const lines: string[] = [];
  for (const p of positions) {
    const sh = Number(p.shares ?? 0);
    if (sh <= 0) continue;
    const avg = Number(p.avg_cost ?? 0);
    const px = refPriceMap.get(p.symbol) ?? avg;
    mktVal += sh * px;
    const name = SYMBOL_NAME_MAP[p.symbol] ?? p.symbol;
    const pnl = avg > 0 ? ((px / avg - 1) * 100).toFixed(1) : "0.0";
    const sign = Number(pnl) >= 0 ? "+" : "";
    const stopStr = p.stop_loss_price ? ` · 止损 \`${Number(p.stop_loss_price).toFixed(3)}\`` : "";
    lines.push(`• **${name}** (${p.symbol}) ${sh.toLocaleString()}份 · 成本 \`${avg.toFixed(3)}\` · 现价 \`${px.toFixed(3)}\` (${sign}${pnl}%)${stopStr}`);
  }
  const totalEq = account.cash + mktVal;

  const elements: any[] = [
    {
      tag: "markdown",
      content:
        `**总资产**：¥${totalEq.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}　|　` +
        `**可用现金**：¥${account.cash.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}\n` +
        (lines.length > 0 ? `\n${lines.join("\n")}` : "\n当前空仓"),
    },
    { tag: "hr" },
    {
      tag: "button",
      text: { tag: "plain_text", content: "快捷记账" },
      type: "primary",
      width: "fill",
      behaviors: [{ type: "callback", value: { action: "open_quick_trade_inline" } }],
    },
  ];
  if (DASHBOARD_URL) {
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: "打开 Web 终端" },
      type: "default",
      width: "fill",
      behaviors: [{ type: "open_url", default_url: DASHBOARD_URL }],
    });
  }

  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: "AShareTrader · 我的持仓" },
      subtitle: { tag: "plain_text", content: `${user.display_name} (${user.user_id})` },
      template: "indigo",
    },
    body: { elements },
  };
}

function buildQuickTradeCard(
  user: any,
  account: { cash: number; initial_capital: number },
  positions: any[],
  latestSignals: any[],
): Record<string, unknown> {
  const today = cnTodayIso();
  const primary = latestSignals.find((s) => s.action === "BUY" || s.action === "SELL") ?? latestSignals[0];
  const defaultSym = primary?.symbol ?? "510300";
  const defaultSide = primary?.action === "SELL" ? "SELL" : "BUY";
  const defaultPrice = primary?.ref_price ? Number(primary.ref_price).toFixed(3) : "";

  const posSummary =
    positions.length > 0
      ? positions.map((p) => {
          const name = SYMBOL_NAME_MAP[p.symbol] ?? p.symbol;
          return `• **${name}** (${p.symbol}) ${Number(p.shares).toLocaleString()}份 · 均价 \`${Number(p.avg_cost).toFixed(3)}\``;
        }).join("\n")
      : "当前空仓";

  const elements: any[] = [
    {
      tag: "markdown",
      content: `**可用现金**：¥${account.cash.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}\n**当前持仓**：\n${posSummary}`,
    },
    { tag: "hr" },
    {
      tag: "form",
      name: "quick_trade_form",
      direction: "vertical",
      vertical_spacing: "8px",
      elements: [
        {
          tag: "select_static",
          name: "symbol",
          width: "fill",
          required: true,
          placeholder: { tag: "plain_text", content: "选择标的" },
          initial_option: defaultSym,
          options: UNIVERSE_OPTIONS.map((u) => ({
            text: { tag: "plain_text", content: `${u.name} (${u.symbol})` },
            value: u.symbol,
          })),
        },
        {
          tag: "select_static",
          name: "side",
          width: "fill",
          required: true,
          placeholder: { tag: "plain_text", content: "交易方向" },
          initial_option: defaultSide,
          options: [
            { text: { tag: "plain_text", content: "买入 (BUY)" }, value: "BUY" },
            { text: { tag: "plain_text", content: "卖出 (SELL)" }, value: "SELL" },
            { text: { tag: "plain_text", content: "入金 (DEPOSIT)" }, value: "DEPOSIT" },
            { text: { tag: "plain_text", content: "出金 (WITHDRAW)" }, value: "WITHDRAW" },
          ],
        },
        {
          tag: "input",
          name: "price",
          width: "fill",
          required: true,
          label: { tag: "plain_text", content: "成交价 / 出入金额" },
          placeholder: { tag: "plain_text", content: "例如 4.125（出入金填总金额）" },
          default_value: defaultPrice,
        },
        {
          tag: "input",
          name: "shares",
          width: "fill",
          required: false,
          label: { tag: "plain_text", content: "成交份数（出入金可留空）" },
          placeholder: { tag: "plain_text", content: "例如 2000" },
        },
        {
          tag: "date_picker",
          name: "trade_date",
          width: "fill",
          required: false,
          placeholder: { tag: "plain_text", content: "成交日期（默认今日）" },
          initial_date: today,
        },
        {
          tag: "button",
          name: "submit_trade",
          text: { tag: "plain_text", content: "提交记账" },
          type: "primary",
          width: "fill",
          form_action_type: "submit",
          behaviors: [{ type: "callback", value: { action: "record_trade" } }],
        },
      ],
    },
  ];

  if (DASHBOARD_URL) {
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: "打开 Web 终端" },
      type: "default",
      width: "fill",
      behaviors: [{ type: "open_url", default_url: DASHBOARD_URL }],
    });
  }

  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: "AShareTrader · 快捷记账" },
      subtitle: { tag: "plain_text", content: `${user.display_name} (${user.user_id})` },
      template: "indigo",
    },
    body: { elements },
  };
}

// --- Ledger Execution (parity with Python LedgerService.record_execution) ---
async function recordTradeForUser(
  userId: string,
  tradeDate: string,
  symbol: string,
  side: string,
  shares: number,
  price: number,
  fee: number,
  signalStopLoss: number | null,
): Promise<{ cash: number; remShares: number | null; stopLoss: number | null }> {
  const account = await getUserAccount(userId);
  const nowIso = new Date().toISOString();
  let remShares: number | null = null;
  let stopLoss: number | null = null;

  if (side === "DEPOSIT") {
    account.cash += price;
    account.initial_capital += price;
    await sbFetch("ledger_account?on_conflict=user_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        user_id: userId,
        initial_capital: account.initial_capital,
        cash: account.cash,
        updated_at: nowIso,
      }),
    });
  } else if (side === "WITHDRAW") {
    account.cash = Math.max(0, account.cash - price);
    await sbFetch("ledger_account?on_conflict=user_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        user_id: userId,
        initial_capital: account.initial_capital,
        cash: account.cash,
        updated_at: nowIso,
      }),
    });
  } else if (side === "BUY") {
    const cost = shares * price + fee;
    account.cash = Math.max(0, account.cash - cost);
    await sbFetch("ledger_account?on_conflict=user_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        user_id: userId,
        initial_capital: account.initial_capital,
        cash: account.cash,
        updated_at: nowIso,
      }),
    });

    const prevRows = await sbFetch(
      `ledger_positions?user_id=eq.${encodeURIComponent(userId)}&symbol=eq.${encodeURIComponent(symbol)}&limit=1`,
    );
    const prev = Array.isArray(prevRows) && prevRows.length > 0 ? prevRows[0] : null;
    const prevShares = prev ? Number(prev.shares ?? 0) : 0;
    const newShares = prevShares + shares;
    const newAvg = prevShares > 0
      ? (prevShares * Number(prev.avg_cost) + shares * price) / newShares
      : price;
    const newHigh = prevShares > 0 ? Math.max(Number(prev.highest_price ?? price), price) : price;
    const prevStop = prev?.stop_loss_price ? Number(prev.stop_loss_price) : null;
    stopLoss = signalStopLoss && signalStopLoss > 0
      ? (prevStop ? Math.max(prevStop, signalStopLoss) : signalStopLoss)
      : prevStop;
    remShares = newShares;

    await sbFetch("ledger_positions?on_conflict=user_id,symbol", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        user_id: userId,
        symbol,
        shares: newShares,
        avg_cost: Number(newAvg.toFixed(4)),
        highest_price: Number(newHigh.toFixed(4)),
        stop_loss_price: stopLoss ? Number(stopLoss.toFixed(4)) : null,
        updated_at: nowIso,
      }),
    });
  } else if (side === "SELL") {
    const prevRows = await sbFetch(
      `ledger_positions?user_id=eq.${encodeURIComponent(userId)}&symbol=eq.${encodeURIComponent(symbol)}&limit=1`,
    );
    const prev = Array.isArray(prevRows) && prevRows.length > 0 ? prevRows[0] : null;
    const heldShares = prev ? Number(prev.shares ?? 0) : 0;
    if (heldShares <= 0) {
      throw new Error("当前未持有该标的，无法卖出");
    }
    if (shares > heldShares) {
      throw new Error(`卖出份数超限（当前仅持有 ${heldShares.toLocaleString()} 份）`);
    }

    const proceeds = shares * price - fee;
    account.cash += proceeds;
    await sbFetch("ledger_account?on_conflict=user_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        user_id: userId,
        initial_capital: account.initial_capital,
        cash: account.cash,
        updated_at: nowIso,
      }),
    });

    const rem = Math.max(0, heldShares - shares);
    remShares = rem;
    if (rem <= 0) {
      await sbFetch(
        `ledger_positions?user_id=eq.${encodeURIComponent(userId)}&symbol=eq.${encodeURIComponent(symbol)}`,
        { method: "DELETE" },
      );
    } else {
      await sbFetch("ledger_positions?on_conflict=user_id,symbol", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates" },
        body: JSON.stringify({
          user_id: userId,
          symbol,
          shares: rem,
          avg_cost: Number(prev.avg_cost),
          highest_price: Number(prev.highest_price),
          stop_loss_price: prev.stop_loss_price ?? null,
          updated_at: nowIso,
        }),
      });
    }
  } else {
    throw new Error(`Unsupported side: ${side}`);
  }

  await sbFetch("ledger_trades", {
    method: "POST",
    body: JSON.stringify({
      user_id: userId,
      trade_date: tradeDate,
      symbol: side === "DEPOSIT" || side === "WITHDRAW" ? "CASH" : symbol,
      side,
      shares: side === "DEPOSIT" || side === "WITHDRAW" ? 0 : shares,
      price,
      fee,
      note: "飞书卡片快捷记账",
    }),
  });

  return { cash: account.cash, remShares, stopLoss };
}

// --- Event & Callback Handlers ---
async function handleMessageEvent(event: any): Promise<void> {
  const msg = event?.message;
  const senderOpenId = event?.sender?.sender_id?.open_id;
  if (!senderOpenId || msg?.chat_type !== "p2p") return;

  let textContent = "";
  try {
    const parsed = JSON.parse(msg.content || "{}");
    textContent = String(parsed.text ?? "").trim();
  } catch {
    textContent = "";
  }

  const user = await findActiveUserByOpenId(senderOpenId);
  if (user) {
    // Keyword-routed response to avoid popping forms on casual messages
    if (/记账|买|卖|成交|入金|出金|交易/i.test(textContent)) {
      const [account, positions, signals] = await Promise.all([
        getUserAccount(user.user_id),
        getUserPositions(user.user_id),
        getLatestSignals(),
      ]);
      const card = buildQuickTradeCard(user, account, positions, signals);
      await sendFeishuMessage(senderOpenId, "interactive", card);
    } else if (/持仓|资产|仓位|余额|止损/i.test(textContent)) {
      const [account, positions, signals] = await Promise.all([
        getUserAccount(user.user_id),
        getUserPositions(user.user_id),
        getLatestSignals(),
      ]);
      const card = buildHoldingsCard(user, account, positions, signals);
      await sendFeishuMessage(senderOpenId, "interactive", card);
    } else {
      await sendFeishuMessage(senderOpenId, "text", {
        text: "回复「记账」打开快捷记账卡片，回复「持仓」查看当前持仓与现金。",
      });
    }
    return;
  }

  // Unapproved user -> check 10-min anti-spam cooldown before notifying admins
  const existingRows = await sbFetch(
    `feishu_access_requests?open_id=eq.${encodeURIComponent(senderOpenId)}&limit=1`,
  );
  const existing = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;
  const withinCooldown =
    existing &&
    existing.status === "pending" &&
    existing.requested_at &&
    Date.now() - Date.parse(existing.requested_at) < APPROVAL_COOLDOWN_MS;

  if (withinCooldown) {
    await sbFetch(`feishu_access_requests?open_id=eq.${encodeURIComponent(senderOpenId)}`, {
      method: "PATCH",
      body: JSON.stringify({ last_message: textContent.slice(0, 200) }),
    });
    await sendFeishuMessage(senderOpenId, "text", {
      text: "你的访问申请已在审批中，请耐心等待管理员处理。",
    });
    return;
  }

  const feishuName = await fetchFeishuUserName(senderOpenId);
  await sbFetch("feishu_access_requests?on_conflict=open_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify({
      open_id: senderOpenId,
      feishu_name: feishuName,
      status: "pending",
      last_message: textContent.slice(0, 200),
      requested_at: new Date().toISOString(),
    }),
  });

  const allUsers = await listAllUsers();
  const boundAdmins = allUsers.filter((u) => u.role === "admin" && u.is_active && u.feishu_open_id);

  if (boundAdmins.length > 0) {
    await sendFeishuMessage(senderOpenId, "text", {
      text: "访问申请已提交，待管理员审批后即可接收每日专属信号与卡片快捷记账。",
    });
    const approvalCard = buildApprovalCard(senderOpenId, feishuName, textContent, allUsers);
    for (const adm of boundAdmins) {
      await sendFeishuMessage(adm.feishu_open_id, "interactive", approvalCard);
    }
  } else {
    // Bootstrap helper when no admin has bound their Feishu open_id yet
    await sendFeishuMessage(senderOpenId, "text", {
      text:
        `访问申请已记录。当前尚未绑定管理员飞书账号。\n` +
        `如你是管理员，请将以下 open_id 填入 Web 后台「团队管理 → 飞书审批与绑定」：\n${senderOpenId}`,
    });
  }
}

async function handleCardCallback(event: any): Promise<Response> {
  const operatorOpenId = event?.operator?.open_id ?? "";
  const actionVal = event?.action?.value ?? {};
  const formVal = event?.action?.form_value ?? {};
  const action = String(actionVal.action ?? "");

  // Signal card "快捷记账" CTA -> send a fresh trade card without modifying the signal card
  if (action === "open_quick_trade") {
    const user = await findActiveUserByOpenId(operatorOpenId);
    if (!user) {
      return jsonResp({ toast: { type: "error", content: "账号未授权或已停用，请联系管理员" } });
    }
    const [account, positions, signals] = await Promise.all([
      getUserAccount(user.user_id),
      getUserPositions(user.user_id),
      getLatestSignals(),
    ]);
    const card = buildQuickTradeCard(user, account, positions, signals);
    await sendFeishuMessage(operatorOpenId, "interactive", card);
    return jsonResp({ toast: { type: "success", content: "已发送快捷记账卡片" } });
  }

  // Inline "继续记一笔" or "快捷记账" on holdings/receipt Card 2.0 -> swap card in-place
  if (action === "open_quick_trade_inline") {
    const user = await findActiveUserByOpenId(operatorOpenId);
    if (!user) {
      return jsonResp({ toast: { type: "error", content: "账号未授权或已停用，请联系管理员" } });
    }
    const [account, positions, signals] = await Promise.all([
      getUserAccount(user.user_id),
      getUserPositions(user.user_id),
      getLatestSignals(),
    ]);
    return jsonResp({
      toast: { type: "info", content: "已打开新的记账表单" },
      card: { type: "raw", data: buildQuickTradeCard(user, account, positions, signals) },
    });
  }

  if (action === "approve_access" || action === "reject_access") {
    const adminUser = await findActiveUserByOpenId(operatorOpenId);
    if (!adminUser || adminUser.role !== "admin") {
      return jsonResp({ toast: { type: "error", content: "仅管理员可审批访问申请" } });
    }
    const applicantOpenId = String(actionVal.applicant_open_id ?? "").trim();
    const applicantName = String(actionVal.applicant_name ?? "").trim();
    if (!applicantOpenId) {
      return jsonResp({ toast: { type: "error", content: "缺少申请人标识" } });
    }

    if (action === "reject_access") {
      await sbFetch(`feishu_access_requests?open_id=eq.${encodeURIComponent(applicantOpenId)}`, {
        method: "PATCH",
        body: JSON.stringify({
          status: "rejected",
          reviewed_at: new Date().toISOString(),
          reviewed_by: adminUser.user_id,
        }),
      });
      return jsonResp({
        toast: { type: "info", content: "已拒绝该访问申请" },
        card: {
          type: "raw",
          data: buildStatusCard(
            "AShareTrader · 已拒绝申请",
            `审批人：${adminUser.display_name}`,
            `已拒绝 **${applicantName || applicantOpenId}** 的私聊访问申请。`,
            "grey",
          ),
        },
      });
    }

    let bindUserId = String(formVal.bind_user_id ?? actionVal.bind_user_id ?? "").trim();
    if (!bindUserId) {
      return jsonResp({ toast: { type: "error", content: "请先选择要绑定的账号" } });
    }

    let tempPwd = "";
    const nowIso = new Date().toISOString();

    // Clear previous binding on this open_id if any
    await sbFetch(`app_users?feishu_open_id=eq.${encodeURIComponent(applicantOpenId)}`, {
      method: "PATCH",
      body: JSON.stringify({ feishu_open_id: null }),
    });

    if (bindUserId === AUTO_CREATE_OPTION) {
      const suffix = applicantOpenId.replace(/[^a-zA-Z0-9]/g, "").slice(-6).toLowerCase() || "member";
      bindUserId = `u_${suffix}`;
      tempPwd = generateTempPassword(8);
      const pwdHash = await hashPasswordPbkdf2(tempPwd);
      const dispName = applicantName || bindUserId;

      await sbFetch("app_users?on_conflict=user_id", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates" },
        body: JSON.stringify({
          user_id: bindUserId,
          display_name: dispName,
          role: "user",
          password_hash: pwdHash,
          is_active: true,
          feishu_open_id: applicantOpenId,
          created_at: nowIso,
        }),
      });
      await sbFetch("ledger_account?on_conflict=user_id", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates" },
        body: JSON.stringify({
          user_id: bindUserId,
          initial_capital: 100000,
          cash: 100000,
          updated_at: nowIso,
        }),
      });
    } else {
      await sbFetch(`app_users?user_id=eq.${encodeURIComponent(bindUserId)}`, {
        method: "PATCH",
        body: JSON.stringify({ feishu_open_id: applicantOpenId }),
      });
    }

    await sbFetch(`feishu_access_requests?open_id=eq.${encodeURIComponent(applicantOpenId)}`, {
      method: "PATCH",
      body: JSON.stringify({
        status: "approved",
        linked_user_id: bindUserId,
        reviewed_at: nowIso,
        reviewed_by: adminUser.user_id,
      }),
    });

    const welcomeText = tempPwd
      ? `管理员已批准你的访问申请并自动创建账号：\n• 用户名：${bindUserId}\n• 初始密码：${tempPwd}\n• 初始本金：¥100,000（首笔成交前可在 Web 终端自行调整）\n\n每个交易日 14:35 将私发你的专属信号；随时回复「记账」或「持仓」即可操作。`
      : `管理员已批准你的访问申请（绑定账号：${bindUserId}）。每个交易日 14:35 将私发你的专属信号；随时回复「记账」或「持仓」即可操作。`;

    sendFeishuMessage(applicantOpenId, "text", { text: welcomeText }).catch((err) =>
      console.error("Welcome DM failed:", err),
    );

    const statusDesc = tempPwd
      ? `已为 **${applicantName || applicantOpenId}** 自动新建账号 \`${bindUserId}\`（初始本金 10 万）并绑定，已向其私发登录凭证。`
      : `已将 **${applicantName || applicantOpenId}** 绑定至账号 \`${bindUserId}\`，下个交易日 14:35 起将自动私发其专属信号。`;

    return jsonResp({
      toast: { type: "success", content: `已批准并绑定至 ${bindUserId}` },
      card: {
        type: "raw",
        data: buildStatusCard("AShareTrader · 已批准并绑定", `审批人：${adminUser.display_name}`, statusDesc, "green"),
      },
    });
  }

  if (action === "record_trade") {
    const user = await findActiveUserByOpenId(operatorOpenId);
    if (!user) {
      return jsonResp({ toast: { type: "error", content: "账号未授权或已停用，请联系管理员" } });
    }

    const symbol = String(formVal.symbol ?? "").trim();
    const side = String(formVal.side ?? "BUY").trim().toUpperCase();
    const price = Number(String(formVal.price ?? "").trim());
    const sharesRaw = String(formVal.shares ?? "").trim();
    const shares = sharesRaw ? Math.round(Number(sharesRaw)) : 0;
    const rawDate = String(formVal.trade_date ?? "").trim();
    const tradeDate = /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : cnTodayIso();

    if (!Number.isFinite(price) || price <= 0) {
      return jsonResp({ toast: { type: "error", content: "请填写大于 0 的成交价或金额" } });
    }
    if ((side === "BUY" || side === "SELL") && (!Number.isFinite(shares) || shares <= 0)) {
      return jsonResp({ toast: { type: "error", content: "买入/卖出必须填写大于 0 的成交份数" } });
    }

    // Attach latest signal stop-loss on BUY
    let signalStopLoss: number | null = null;
    if (side === "BUY") {
      const latestSignals = await getLatestSignals();
      const matchedSig = latestSignals.find((s) => s.symbol === symbol && s.stop_loss_price);
      if (matchedSig) {
        signalStopLoss = Number(matchedSig.stop_loss_price);
      }
    }

    const fee = side === "BUY" || side === "SELL" ? Number((shares * price * 0.0001).toFixed(2)) : 0;
    let res: { cash: number; remShares: number | null; stopLoss: number | null };
    try {
      res = await recordTradeForUser(user.user_id, tradeDate, symbol, side, shares, price, fee, signalStopLoss);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return jsonResp({ toast: { type: "error", content: msg } });
    }

    const sideLabel: Record<string, string> = {
      BUY: "买入",
      SELL: "卖出",
      DEPOSIT: "入金",
      WITHDRAW: "出金",
    };
    const symName = SYMBOL_NAME_MAP[symbol] ?? symbol;
    const detailLine =
      side === "BUY" || side === "SELL"
        ? `**${sideLabel[side]}** ${symName} \`${symbol}\` · ${shares.toLocaleString()} 份 @ \`${price.toFixed(3)}\`（估算手续费 ¥${fee.toFixed(2)}）`
        : `**${sideLabel[side]}** ¥${price.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;
    const posLine = res.remShares !== null ? `\n当前该标的持仓：${res.remShares.toLocaleString()} 份` : "";
    const stopLine = side === "BUY" && res.stopLoss ? ` · 止损 \`${res.stopLoss.toFixed(3)}\`` : "";

    return jsonResp({
      toast: { type: "success", content: "记账成功，已同步至个人账本" },
      card: {
        type: "raw",
        data: buildStatusCard(
          "AShareTrader · 记账成功",
          `${tradeDate} · ${user.display_name}`,
          `${detailLine}${posLine}${stopLine}\n当前可用现金：¥${res.cash.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`,
          "green",
          true,
        ),
      },
    });
  }

  return jsonResp({ toast: { type: "info", content: "已收到交互" } });
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return jsonResp({ ok: true, service: "ashare-feishu-bot" });
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonResp({ error: "Invalid JSON" }, 400);
  }

  // 1. Feishu URL verification challenge
  if (body.type === "url_verification" && body.challenge) {
    if (FEISHU_VERIFICATION_TOKEN && body.token !== FEISHU_VERIFICATION_TOKEN) {
      return jsonResp({ error: "Invalid verification token" }, 403);
    }
    return jsonResp({ challenge: body.challenge });
  }

  // Verify token for Schema 2.0 events & callbacks
  const token = body?.header?.token ?? body?.token ?? "";
  if (FEISHU_VERIFICATION_TOKEN && token !== FEISHU_VERIFICATION_TOKEN) {
    return jsonResp({ error: "Invalid verification token" }, 403);
  }

  const eventType = body?.header?.event_type ?? "";
  const eventId = body?.header?.event_id ?? "";

  try {
    // 2. Card Callback (must respond synchronously within 3s)
    if (eventType === "card.action.trigger") {
      return await handleCardCallback(body.event);
    }

    // 3. DM Message Event (deduplicate retries)
    if (eventType === "im.message.receive_v1") {
      if (eventId && SEEN_EVENTS.has(eventId)) {
        return jsonResp({ ok: true, dedup: true });
      }
      if (eventId) {
        SEEN_EVENTS.add(eventId);
        if (SEEN_EVENTS.size > 500) {
          const first = SEEN_EVENTS.values().next().value;
          if (first) SEEN_EVENTS.delete(first);
        }
      }
      await handleMessageEvent(body.event);
      return jsonResp({ ok: true });
    }

    return jsonResp({ ok: true, ignored: eventType || "unknown" });
  } catch (err) {
    console.error("feishu-bot error:", err);
    return jsonResp({ error: String(err) }, 500);
  }
});
