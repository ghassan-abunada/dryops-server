-- Copies of invoices / payments that were deleted in JobNimbus, saved by the
-- daily sweeps (finSweep.js) just before the row is removed here. Run this
-- BEFORE deploying the sweep: without the table the sweep stops before deleting.
-- Service key only: row level security on, no policies, no app grants.
create table if not exists public.deleted_financials (
  kind       text not null check (kind in ('invoices', 'payments')),
  jn_id      text not null,
  record     jsonb not null,          -- the full row at deletion time
  deleted_at timestamptz not null default now(),
  primary key (kind, jn_id)
);

alter table public.deleted_financials enable row level security;
revoke all on public.deleted_financials from anon, authenticated;
grant select, insert, update, delete on public.deleted_financials to service_role;
