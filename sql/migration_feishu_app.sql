-- AShareTrader Incremental Migration: Feishu Enterprise App DM + Access Approval
-- Run this once in Supabase SQL Editor on an existing deployment.

-- 1. Bind each AShareTrader user to a Feishu open_id (1-to-1, nullable)
ALTER TABLE public.app_users
    ADD COLUMN IF NOT EXISTS feishu_open_id TEXT UNIQUE;

-- 2. Access approval queue for unapproved Feishu users who DM the bot
CREATE TABLE IF NOT EXISTS public.feishu_access_requests (
    open_id        TEXT PRIMARY KEY,
    feishu_name    TEXT NOT NULL DEFAULT '',
    status         TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'revoked')) DEFAULT 'pending',
    linked_user_id TEXT,
    last_message   TEXT,
    requested_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reviewed_at    TIMESTAMPTZ,
    reviewed_by    TEXT
);

CREATE INDEX IF NOT EXISTS idx_feishu_access_status
    ON public.feishu_access_requests (status, requested_at DESC);

ALTER TABLE public.feishu_access_requests ENABLE ROW LEVEL SECURITY;
