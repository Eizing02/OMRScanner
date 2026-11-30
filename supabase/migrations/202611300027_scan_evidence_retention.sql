-- Apply after 026. Evidence cleanup is explicitly initiated by the owning
-- workspace. No scheduled jobs, automatic deletion or score changes.
begin;
do $$ begin
  if not exists(select 1 from private.app_installation where version='202611300026') then
    raise exception 'INSTALL_026_FIRST';
  end if;
end $$;

alter table public.exams add column if not exists keep_scan_images boolean not null default false;
alter table public.scan_uploads
  add column if not exists last_attempt_at timestamptz,
  add column if not exists image_cleanup_started_at timestamptz,
  add column if not exists images_removed_at timestamptz;
create index if not exists scan_uploads_cleanup_workspace on public.scan_uploads(school_id,created_at)
  where images_removed_at is null;

-- Keep the current lock order and remember the most recent retry. Once an
-- abandoned upload is claimed, it cannot write anything back to that path.
create or replace function public.reserve_scan_upload(input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=(input->>'school_id')::uuid; target uuid:=(input->>'exam_id')::uuid;
  request_uuid uuid:=(input->>'request_id')::uuid; row public.scan_uploads; root text;
begin
  if not private.owns_workspace(tenant) then raise exception 'FORBIDDEN'; end if;
  if target is null or request_uuid is null or input->>'payload_hash' is null or input->>'payload_hash' !~ '^[a-f0-9]{64}$' then
    raise exception 'INVALID_SCAN';
  end if;
  perform private.require_active_exam(tenant,target);
  perform pg_advisory_xact_lock(hashtextextended(tenant::text||request_uuid::text,0));
  select * into row from public.scan_uploads where school_id=tenant and request_id=request_uuid for update;
  if found then
    if row.payload_hash<>input->>'payload_hash' or row.exam_id is distinct from target then raise exception 'SCAN_REQUEST_CONFLICT'; end if;
    if row.status<>'complete' then
      if row.image_cleanup_started_at is not null then raise exception 'SCAN_UPLOAD_EXPIRED'; end if;
      update public.scan_uploads set status='staging',last_attempt_at=now() where id=row.id returning * into row;
    end if;
  else
    root:=tenant::text||'/'||request_uuid::text;
    insert into public.scan_uploads(school_id,exam_id,request_id,payload_hash,original_path,processed_path,created_by,last_attempt_at)
      values(tenant,target,request_uuid,input->>'payload_hash',null,root||'/processed.jpg',auth.uid(),now()) returning * into row;
  end if;
  return to_jsonb(row);
end; $$;

create or replace function private.can_upload_scan(path text) returns boolean
language plpgsql security definer set search_path='' as $$
declare row public.scan_uploads;
begin
  select * into row from public.scan_uploads where status='staging' and (path=original_path or path=processed_path);
  if not found or not private.owns_workspace(row.school_id) or row.exam_id is null then return false; end if;
  perform private.require_active_exam(row.school_id,row.exam_id);
  return exists(select 1 from public.scan_uploads u where u.id=row.id and u.status='staging' and u.image_cleanup_started_at is null);
end; $$;

create or replace function private.can_delete_scan(path text) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.scan_uploads u where private.owns_workspace(u.school_id) and
    ((u.status in ('staging','failed') and (path=u.original_path or path=u.processed_path))
      or (u.status='complete' and path=u.original_path and path<>u.processed_path and exists(select 1 from storage.objects p where p.bucket_id='scan-images' and p.name=u.processed_path))
      or (u.image_cleanup_started_at is not null and u.images_removed_at is null
        and path like u.school_id::text||'/%' and (path=u.original_path or path=u.processed_path))))
    or exists(select 1 from public.exam_cleanup_jobs j where private.owns_workspace(j.school_id) and j.status='pending' and j.paths ? path);
$$;

create or replace function private.scan_evidence_cleanup_kind(u public.scan_uploads, hold boolean)
returns text language sql stable set search_path='' as $$
  select case
    when u.images_removed_at is not null then null
    when u.image_cleanup_started_at is not null then 'resume'
    when u.status in ('staging','failed')
      and coalesce(u.last_attempt_at,u.created_at)<=now()-interval '7 days'
      and not exists(select 1 from public.scan_records s where s.school_id=u.school_id and s.upload_id=u.id)
      then 'unused'
    when u.status='complete' and not hold
      and exists(select 1 from public.scan_records s where s.school_id=u.school_id and s.upload_id=u.id)
      and not exists(select 1 from public.scan_records s where s.school_id=u.school_id and s.upload_id=u.id and
        (case s.scan_status when 'confirmed' then s.confirmed_at when 'rejected' then s.updated_at end
          <=now()-interval '30 days') is not true)
      then 'expired'
  end;
$$;

create or replace function public.manage_scan_evidence(input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=(input->>'school_id')::uuid; action text:=input->>'action';
  target uuid; upload public.scan_uploads; exam public.exams; kind text;
  ids uuid[]; paths text[]:='{}'; items jsonb; held jsonb; processed_count integer:=0;
begin
  if not private.owns_workspace(tenant) then raise exception 'FORBIDDEN'; end if;
  if action='preview' then
    select coalesce(jsonb_agg(jsonb_build_object('uploadId',entry.id,'examId',entry.exam_id,'title',entry.title,
      'kind',entry.kind,'files',entry.files,'bytes',entry.bytes) order by entry.priority,entry.created_at,entry.id),'[]')
      into items from (
        select u.id,u.exam_id,coalesce(e.title,'ชุดสอบเดิม') title,u.created_at,k.kind,
          case k.kind when 'resume' then 0 when 'unused' then 1 else 2 end priority,media.files,media.bytes
        from public.scan_uploads u
        left join public.exams e on e.id=u.exam_id and e.school_id=u.school_id
        cross join lateral (select private.scan_evidence_cleanup_kind(u,coalesce(e.keep_scan_images,false)) kind) k
        cross join lateral (select count(*) files,coalesce(sum(case when (o.metadata->>'size') ~ '^[0-9]{1,12}$' then (o.metadata->>'size')::bigint else 0 end),0) bytes
          from storage.objects o where o.bucket_id='scan-images' and o.name in (u.original_path,u.processed_path)) media
        where u.school_id=tenant and u.images_removed_at is null and coalesce(e.deleting,false)=false
          and k.kind is not null and (media.files>0 or k.kind='resume')
        order by priority,u.created_at,u.id limit 50
      ) entry;
    select coalesce(jsonb_agg(jsonb_build_object('examId',e.id,'title',e.title) order by e.title,e.id),'[]') into held
      from public.exams e where e.school_id=tenant and e.keep_scan_images and not e.deleting;
    return jsonb_build_object('items',items,'heldExams',held);
  end if;
  perform pg_advisory_xact_lock(hashtextextended('scan:'||tenant::text,0));
  if action='hold' then
    target:=(input->>'examId')::uuid;
    if target is null or jsonb_typeof(input->'keep') is distinct from 'boolean' then raise exception 'INVALID_REVIEW'; end if;
    perform private.require_active_exam(tenant,target);
    if (input->>'keep')::boolean and exists(select 1 from public.scan_uploads u where u.school_id=tenant and u.exam_id=target
      and u.status='complete' and u.image_cleanup_started_at is not null and u.images_removed_at is null) then
      raise exception 'SCAN_EVIDENCE_CLEANUP_PENDING';
    end if;
    update public.exams set keep_scan_images=(input->>'keep')::boolean where school_id=tenant and id=target;
    return jsonb_build_object('kept',(input->>'keep')::boolean);
  end if;
  if action is null or action not in ('begin','finish') or
    jsonb_typeof(input->'uploadIds') is distinct from 'array' then raise exception 'INVALID_REVIEW'; end if;
  if jsonb_array_length(input->'uploadIds') not between 1 and 50 then raise exception 'INVALID_REVIEW'; end if;
  select array_agg(distinct value::uuid) into ids from jsonb_array_elements_text(input->'uploadIds');
  if cardinality(ids)<>jsonb_array_length(input->'uploadIds') or array_position(ids,null) is not null then raise exception 'INVALID_REVIEW'; end if;
  foreach target in array ids loop
    select * into upload from public.scan_uploads where school_id=tenant and id=target for update;
    if not found then raise exception 'SCAN_EVIDENCE_STALE'; end if;
    if upload.images_removed_at is not null then continue; end if;
    select * into exam from public.exams where school_id=tenant and id=upload.exam_id;
    if coalesce(exam.deleting,false) then raise exception 'SCAN_EVIDENCE_STALE'; end if;
    if upload.processed_path not like tenant::text||'/%' or
      (upload.original_path is not null and upload.original_path not like tenant::text||'/%') then
      raise exception 'INVALID_IMAGE_PATH';
    end if;
    if action='begin' then
      kind:=private.scan_evidence_cleanup_kind(upload,coalesce(exam.keep_scan_images,false));
      if kind is null then raise exception 'SCAN_EVIDENCE_STALE'; end if;
      update public.scan_uploads set image_cleanup_started_at=now(),
        status=case when status='complete' then status else 'failed' end
        where id=upload.id and image_cleanup_started_at is null;
      paths:=paths||array(select o.name from storage.objects o where o.bucket_id='scan-images'
        and o.name in (upload.original_path,upload.processed_path));
    else
      if upload.image_cleanup_started_at is null or exists(select 1 from storage.objects o where o.bucket_id='scan-images'
        and o.name in (upload.original_path,upload.processed_path)) then raise exception 'SCAN_EVIDENCE_CLEANUP_PENDING'; end if;
      update public.scan_uploads set images_removed_at=now() where id=upload.id;
      insert into public.audit_logs(school_id,actor_user_id,action,module_name,resource_type,resource_id,new_values,display_message)
        values(tenant,auth.uid(),'remove_scan_images','scan','scan_upload',upload.id,
          jsonb_build_object('kept_results',upload.status='complete'),'ล้างไฟล์ภาพสแกนตามระยะเก็บ');
      processed_count:=processed_count+1;
    end if;
  end loop;
  return jsonb_build_object('paths',to_jsonb(array(select distinct path from unnest(paths) path)),
    'uploadsFinished',processed_count);
end; $$;

revoke all on function private.scan_evidence_cleanup_kind(public.scan_uploads,boolean),
  public.manage_scan_evidence(jsonb) from public,anon,authenticated,service_role;
grant execute on function public.manage_scan_evidence(jsonb) to authenticated;
insert into private.app_installation(version) values('202611300027') on conflict do nothing;
notify pgrst,'reload schema';
commit;
