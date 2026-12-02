-- A new approval seals the exact PDF and the certified claim snapshot.
-- Do not backfill old logs: old or unmatched PDFs are not sent automatically.
begin;
alter table public.mileage_logs
  add column signed_pdf_seal text check (signed_pdf_seal ~ '^[a-f0-9]{64}$');
commit;
