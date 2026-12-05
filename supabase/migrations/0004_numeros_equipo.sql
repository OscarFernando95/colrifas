-- COLRIFAS · números de WhatsApp del equipo.
-- Ejecutar después de 0003. Se puede correr más de una vez.
-- Cada sorteo elige a cuál de estos números llegan las reservas hechas desde la web.

create table if not exists public.team_numbers (
  id uuid primary key default gen_random_uuid(),
  label text not null check (char_length(btrim(label)) between 1 and 40),
  -- Solo dígitos, con indicativo (573001234567).
  phone text not null unique check (phone ~ '^\d{11,15}$'),
  created_at timestamptz not null default now()
);

alter table public.draws add column if not exists team_number_id uuid references public.team_numbers (id) on delete set null;

-- El número actual del equipo (solo la primera vez). Los demás se agregan y cambian desde el panel.
insert into public.team_numbers (label, phone)
select 'WhatsApp 1', '573103259919'
 where not exists (select 1 from public.team_numbers);

alter table public.team_numbers enable row level security;
revoke all on public.team_numbers from anon, authenticated;
grant all on public.team_numbers to service_role;
