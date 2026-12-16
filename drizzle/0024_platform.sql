CREATE TABLE platform_members (
 user_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE RESTRICT,
 role text NOT NULL CHECK(role IN ('super_admin','admin','support','finance','compliance')),
 active boolean NOT NULL DEFAULT true, updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO platform_members(user_id,role) SELECT id,'admin' FROM "user" WHERE role='admin';
--> statement-breakpoint
CREATE TABLE platform_invitations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, role text NOT NULL,
 invited_by text NOT NULL, expires_at timestamptz NOT NULL DEFAULT now()+interval '48 hours',
 accepted_at timestamptz, revoked_at timestamptz
);
--> statement-breakpoint
CREATE TABLE merchant_account_status (
 merchant_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
 status text NOT NULL CHECK(status IN ('active','suspended','closed')),
 reason text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE platform_audit_logs (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor_id text NOT NULL, actor_role text NOT NULL,
 merchant_id text, action text NOT NULL, target text, reason text, details jsonb NOT NULL DEFAULT '{}',
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX platform_history ON platform_audit_logs(merchant_id,created_at DESC);
--> statement-breakpoint
CREATE TABLE support_tickets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), merchant_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
 subject text NOT NULL, category text NOT NULL, priority text NOT NULL DEFAULT 'normal',
 status text NOT NULL DEFAULT 'open', assigned_to text REFERENCES platform_members(user_id),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX ticket_merchant ON support_tickets(merchant_id,updated_at DESC);
--> statement-breakpoint
CREATE TABLE support_messages (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ticket_id uuid NOT NULL REFERENCES support_tickets(id),
 author_id text NOT NULL, body text NOT NULL, internal boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE support_access_requests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ticket_id uuid NOT NULL REFERENCES support_tickets(id),
 agent_id text NOT NULL REFERENCES platform_members(user_id), reason text NOT NULL,
 requested_at timestamptz NOT NULL DEFAULT now(), approved_at timestamptz,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
 ended_at timestamptz, outcome text NOT NULL DEFAULT 'pending'
);
--> statement-breakpoint
CREATE INDEX support_grants ON support_access_requests(ticket_id,expires_at);
--> statement-breakpoint
CREATE TABLE support_attachments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),ticket_id uuid NOT NULL REFERENCES support_tickets(id),
 author_id text NOT NULL,mime text NOT NULL, content bytea NOT NULL CHECK(octet_length(content)<=10485760),
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE platform_job_runs (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,completed_at timestamptz NOT NULL DEFAULT now(),
 status text NOT NULL, duration_ms integer NOT NULL, checked integer, failures integer
);
--> statement-breakpoint
CREATE TABLE platform_plan_versions (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,code varchar(20) NOT NULL,name varchar(80) NOT NULL,
 price_ore integer NOT NULL CHECK(price_ore>0),limits jsonb NOT NULL,archived boolean NOT NULL,
 effective_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
CREATE INDEX plan_revision ON platform_plan_versions(code,effective_at DESC,id DESC);
--> statement-breakpoint
CREATE TABLE announcement_campaigns (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), author_id text NOT NULL, title text NOT NULL, body text NOT NULL,
 merchant_id text REFERENCES "user"(id), created_at timestamptz NOT NULL DEFAULT now(),sent_at timestamptz,
 recipient_count integer NOT NULL DEFAULT 0,
 scheduled_at timestamptz, cancelled_at timestamptz, send_email boolean NOT NULL DEFAULT false,
 send_device boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE TABLE announcement_recipients (
 campaign_id uuid NOT NULL REFERENCES announcement_campaigns(id),
 merchant_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 notification_id uuid REFERENCES notifications(id) ON DELETE SET NULL,
 PRIMARY KEY(campaign_id,merchant_id)
);
