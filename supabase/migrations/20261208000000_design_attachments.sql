begin;

insert into storage.buckets (id, name, public, file_size_limit)
values ('design-attachments', 'design-attachments', false, 52428800)
on conflict (id) do update
set public = false, file_size_limit = excluded.file_size_limit;

create or replace function public.can_access_design_attachment(object_name text)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select cardinality(string_to_array(object_name, '/')) = 3 and exists (
    select 1
    from public.profiles actor
    where actor.id = (select auth.uid())
      and actor.disabled_at is null
      and (
        (split_part(object_name, '/', 1) = 'request' and exists (
          select 1 from public.design_requests task
          where task.id::text = split_part(object_name, '/', 2)
            and (actor.role = 'admin' or task.assignee_email = actor.email)
        ))
        or (split_part(object_name, '/', 1) = 'plan' and exists (
          select 1 from public.content_plans task
          where task.id::text = split_part(object_name, '/', 2)
            and (actor.role = 'admin' or task.designer_email = actor.email)
        ))
      )
  );
$$;

revoke all on function public.can_access_design_attachment(text) from public;
grant execute on function public.can_access_design_attachment(text) to authenticated;

create policy design_attachments_read on storage.objects for select to authenticated
using (bucket_id = 'design-attachments' and public.can_access_design_attachment(name));
create policy design_attachments_upload on storage.objects for insert to authenticated
with check (bucket_id = 'design-attachments' and public.can_access_design_attachment(name));

-- Prevent permissive policies for other buckets from widening access to this bucket.
create policy design_attachments_anon_guard on storage.objects as restrictive for all to anon
using (bucket_id <> 'design-attachments') with check (bucket_id <> 'design-attachments');
create policy design_attachments_read_guard on storage.objects as restrictive for select to authenticated
using (bucket_id <> 'design-attachments' or public.can_access_design_attachment(name));
create policy design_attachments_upload_guard on storage.objects as restrictive for insert to authenticated
with check (bucket_id <> 'design-attachments' or public.can_access_design_attachment(name));
create policy design_attachments_update_guard on storage.objects as restrictive for update to authenticated
using (bucket_id <> 'design-attachments') with check (bucket_id <> 'design-attachments');
create policy design_attachments_delete_guard on storage.objects as restrictive for delete to authenticated
using (bucket_id <> 'design-attachments');

commit;
