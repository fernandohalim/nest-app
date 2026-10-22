-- 3.5: record payments instead of yes/no "settled" flags.
-- a payment is real money that moved between two trip members. it shifts
-- balances exactly like a tiny bill would (from gets credit, to gets debit),
-- so who-pays-who keeps being right when bills are added / edited / removed
-- after someone already paid: it shows the difference, or a refund.
--
-- expense_id is set when the payment came from "mark paid" on one bill's
-- share; that bill's row then compares paid vs its current share. deleting
-- the bill keeps the payment (the money still moved) as a plain trip payment.
--
-- RLS stays off like trips / members / expenses (link-shared trips).

create table if not exists public.trip_payments (
  id          uuid primary key default gen_random_uuid(),
  trip_id     uuid not null references public.trips(id) on delete cascade,
  from_member uuid not null references public.members(id) on delete cascade,
  to_member   uuid not null references public.members(id) on delete cascade,
  amount      numeric not null check (amount > 0),
  expense_id  uuid references public.expenses(id) on delete set null,
  paid_at     timestamptz not null default now(),
  created_by  uuid references auth.users(id) on delete set null,
  check (from_member <> to_member)
);

create index if not exists trip_payments_trip_id_idx
  on public.trip_payments (trip_id);
create index if not exists trip_payments_expense_id_idx
  on public.trip_payments (expense_id);

-- a payment is trip activity: restart the 7-day retention countdown
create trigger update_trip_on_payment
  after insert or update or delete on public.trip_payments
  for each row execute function public.update_trip_timestamp();

alter publication supabase_realtime add table public.trip_payments;

-- backfill: every legacy settled flag on a trip bill becomes a tagged
-- payment for the share as it stands today (split across payers by what
-- each fronted). idempotent — skips shares that already have a payment, so
-- it can be re-run right before deploy to pick up flags the old build set.
-- the trigger is paused so backfilled trips don't all get their retention
-- countdown restarted.
alter table public.trip_payments disable trigger update_trip_on_payment;

insert into public.trip_payments
  (trip_id, from_member, to_member, amount, expense_id, paid_at)
select e.trip_id,
       s.key::uuid,
       p.key::uuid,
       (e.owed_by->>s.key)::numeric * p.value::numeric / tp.total,
       e.id,
       e.created_at
from public.expenses e
cross join lateral jsonb_each_text(coalesce(e.settled_shares, '{}'::jsonb)) s
cross join lateral jsonb_each_text(e.paid_by) p
cross join lateral (
  select sum(v::numeric) as total from jsonb_each_text(e.paid_by) x(k, v)
) tp
where e.trip_id is not null
  and s.value = 'true'
  and s.key <> p.key
  and tp.total > 0
  and p.value::numeric > 0
  and coalesce((e.owed_by->>s.key)::numeric, 0) > 0
  and exists (select 1 from public.members m where m.id = s.key::uuid and m.trip_id = e.trip_id)
  and exists (select 1 from public.members m where m.id = p.key::uuid and m.trip_id = e.trip_id)
  and not exists (
    select 1 from public.trip_payments tp2
    where tp2.expense_id = e.id and tp2.from_member = s.key::uuid
  );

alter table public.trip_payments enable trigger update_trip_on_payment;
