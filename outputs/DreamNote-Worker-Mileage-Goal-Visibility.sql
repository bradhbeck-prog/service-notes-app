-- Used only for the worker's standalone mileage trip-purpose picker.
alter table public.participant_goals
  add column if not exists show_in_worker_mileage boolean not null default true;
