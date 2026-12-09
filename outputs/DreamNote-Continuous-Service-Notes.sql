-- Apply before deploying the matching application code.
begin;

alter table public.participants
  add column continuous_notes_enabled boolean not null default false;

-- One signed note, with each service/time/location preserved. Existing
-- notes remain single-service and keep their original fields and signatures.
alter table public.service_notes
  add column service_segments jsonb,
  add constraint service_notes_segment_list check (
    service_segments is null or case when jsonb_typeof(service_segments) = 'array'
      then jsonb_array_length(service_segments) between 2 and 12 else false end
  );

commit;
