-- JobNimbus activity history, filled by the "Activity is Created or Modified" automation webhook
-- (POST /webhooks/jobnimbus/activities, server.js). One row per JobNimbus activity: a note, a status change,
-- an invoice / estimate / task / contact being created or modified. Service key only: no policies, so no
-- signed-in user reads it directly.
--
-- No location_id column on purpose: JobNimbus's own location id is kept (jn_location_id) and joined to
-- locations.jn_location_id when read, so merged locations need no redirect trigger here.

create table if not exists public.jn_activities (
  jn_id            text primary key,                 -- the activity's jnid
  record_type      text,                             -- 'Note', 'Invoice Created', 'Job Modified', …
  note             text,                             -- the note text, or JobNimbus's own line for system activities
  is_status_change boolean not null default false,
  created_by       text,                             -- JobNimbus user jnid
  created_by_name  text,
  primary_type     text,                             -- what it hangs off: 'job', 'contact', …
  primary_jn_id    text,
  primary_name     text,
  job_jn_id        text,                             -- the job it belongs to (primary when a job, else the first related job)
  jn_location_id   integer,
  related          jsonb,                            -- [{ id, type, name }] as JobNimbus sends it
  jn_created       timestamptz,
  jn_updated       timestamptz,
  received_at      timestamptz not null default now()
);

create index if not exists jn_activities_job_idx      on public.jn_activities (job_jn_id, jn_created desc);
create index if not exists jn_activities_location_idx on public.jn_activities (jn_location_id, jn_created desc);
create index if not exists jn_activities_created_idx  on public.jn_activities (jn_created desc);

alter table public.jn_activities enable row level security;
revoke all on public.jn_activities from anon, authenticated;
