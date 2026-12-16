-- Super Admin portal, second step. Additive only: no fiscal, receipt, invoice or account row is rewritten.

-- Platform staff: when they joined, who invited them, and whether they left StarPay (deactivated) or are only suspended.
ALTER TABLE platform_members
 ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN invited_by text,
 ADD COLUMN deactivated_at timestamptz,
 ADD CONSTRAINT platform_members_deactivated_inactive CHECK (deactivated_at IS NULL OR NOT active);
--> statement-breakpoint
-- Only a hash of the secret in the invitation link is stored.
ALTER TABLE platform_invitations
 ADD COLUMN token_hash text UNIQUE,
 ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
--> statement-breakpoint
CREATE TABLE merchant_status_history (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 merchant_id text NOT NULL,
 previous_status text,
 status text NOT NULL CHECK (status IN ('active','suspended','closed')),
 reason text NOT NULL,
 actor_id text,
 actor_role text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX merchant_status_history_merchant ON merchant_status_history(merchant_id, id DESC);
--> statement-breakpoint
-- Merchants that already sell live keep their access: they are recorded as active, not sent back to review.
INSERT INTO merchant_account_status(merchant_id, status, reason)
 SELECT u.id, 'active', 'Already trading when account status was introduced'
 FROM "user" u
 WHERE u.role = 'merchant' AND u."cvrVerifiedAt" IS NOT NULL
   AND EXISTS (SELECT 1 FROM pos_transactions t WHERE t.merchant_id = u.id AND NOT t.is_training)
 ON CONFLICT (merchant_id) DO NOTHING;
--> statement-breakpoint
INSERT INTO merchant_status_history(merchant_id, status, reason, actor_role, created_at)
 SELECT merchant_id, status, reason, 'migration', updated_at FROM merchant_account_status;
--> statement-breakpoint
ALTER TABLE support_tickets
 ADD COLUMN ticket_number bigint GENERATED ALWAYS AS IDENTITY,
 ADD COLUMN branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
 ADD COLUMN register_id uuid REFERENCES pos_registers(id) ON DELETE SET NULL,
 ADD COLUMN transaction_id uuid REFERENCES pos_transactions(id) ON DELETE SET NULL,
 ADD COLUMN escalated_to text CHECK (escalated_to IN ('finance','compliance')),
 ADD COLUMN last_reply_by text NOT NULL DEFAULT 'merchant' CHECK (last_reply_by IN ('merchant','staff')),
 ADD COLUMN resolved_at timestamptz;
--> statement-breakpoint
CREATE UNIQUE INDEX support_tickets_number ON support_tickets(ticket_number);
--> statement-breakpoint
CREATE INDEX support_tickets_queue ON support_tickets(status, updated_at DESC);
--> statement-breakpoint
UPDATE support_tickets SET resolved_at = updated_at WHERE status IN ('resolved','closed');
--> statement-breakpoint
ALTER TABLE support_access_requests ADD COLUMN first_viewed_at timestamptz;
--> statement-breakpoint
ALTER TABLE platform_audit_logs
 ADD COLUMN category text NOT NULL DEFAULT 'operations'
  CHECK (category IN ('operations','support','finance','compliance','administration')),
 ADD COLUMN previous_values jsonb,
 ADD COLUMN updated_values jsonb,
 ADD COLUMN request_id text,
 ADD COLUMN result text NOT NULL DEFAULT 'success' CHECK (result IN ('success','denied','failed'));
--> statement-breakpoint
UPDATE platform_audit_logs SET category = CASE
  WHEN action LIKE 'ticket%' OR action LIKE 'support%' OR action IN ('assigned','access_requested','internal_note') THEN 'support'
  WHEN action LIKE 'subscription%' OR action IN ('plan_revision','trial_extended') THEN 'finance'
  WHEN action LIKE 'staff%' OR action LIKE 'invitation%' OR action = 'first_super_admin' THEN 'administration'
  ELSE 'operations' END;
--> statement-breakpoint
CREATE INDEX platform_audit_category ON platform_audit_logs(category, id DESC);
--> statement-breakpoint
CREATE INDEX platform_audit_actor ON platform_audit_logs(actor_id, id DESC);
--> statement-breakpoint
CREATE FUNCTION starpay_platform_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'append-only: platform history % cannot be modified', TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;
--> statement-breakpoint
CREATE TRIGGER platform_audit_logs_append_only BEFORE UPDATE OR DELETE ON platform_audit_logs
 FOR EACH ROW EXECUTE FUNCTION starpay_platform_history_guard();
--> statement-breakpoint
CREATE TRIGGER merchant_status_history_append_only BEFORE UPDATE OR DELETE ON merchant_status_history
 FOR EACH ROW EXECUTE FUNCTION starpay_platform_history_guard();
--> statement-breakpoint
-- Who an announcement is for. merchant_id is kept for campaigns written before audiences existed.
ALTER TABLE announcement_campaigns ADD COLUMN audience jsonb NOT NULL DEFAULT '{"type":"active"}';
--> statement-breakpoint
UPDATE announcement_campaigns SET audience = jsonb_build_object('type','merchants','ids',jsonb_build_array(merchant_id))
 WHERE merchant_id IS NOT NULL;
--> statement-breakpoint
-- Registers an announcement was addressed to, and when each one confirmed that it was shown.
CREATE TABLE announcement_devices (
 campaign_id uuid NOT NULL REFERENCES announcement_campaigns(id),
 device_token_id uuid NOT NULL REFERENCES pos_device_tokens(id) ON DELETE CASCADE,
 acknowledged_at timestamptz,
 PRIMARY KEY (campaign_id, device_token_id)
);
--> statement-breakpoint
CREATE INDEX announcement_devices_device ON announcement_devices(device_token_id);
--> statement-breakpoint
CREATE INDEX announcement_recipients_merchant ON announcement_recipients(merchant_id);
--> statement-breakpoint
-- Non-secret platform configuration. Credentials stay in the environment.
CREATE TABLE platform_settings (
 key text PRIMARY KEY,
 value jsonb NOT NULL,
 updated_by text,
 updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE platform_job_runs
 ADD COLUMN job text NOT NULL DEFAULT 'scheduler',
 ADD COLUMN detail text;
--> statement-breakpoint
CREATE INDEX platform_job_runs_job ON platform_job_runs(job, id DESC);
--> statement-breakpoint
-- Results of journal and Z-report verifications started from the compliance console.
CREATE TABLE compliance_checks (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 merchant_id text NOT NULL,
 kind text NOT NULL CHECK (kind IN ('journal','z_reports')),
 status text NOT NULL CHECK (status IN ('passed','failed')),
 details jsonb NOT NULL DEFAULT '{}',
 checked_by text,
 checked_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX compliance_checks_merchant ON compliance_checks(merchant_id, kind, id DESC);
--> statement-breakpoint
ALTER TABLE platform_plan_versions
 ADD COLUMN yearly_price_ore integer CHECK (yearly_price_ore > 0),
 ADD COLUMN extra_register_ore integer CHECK (extra_register_ore > 0),
 ADD COLUMN trial_days integer CHECK (trial_days BETWEEN 0 AND 365),
 ADD COLUMN features jsonb NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE subscriptions ADD COLUMN billing_interval varchar(5) NOT NULL DEFAULT 'month'
 CHECK (billing_interval IN ('month','year'));
--> statement-breakpoint
ALTER TABLE pos_registers ADD COLUMN app_version varchar(40);
