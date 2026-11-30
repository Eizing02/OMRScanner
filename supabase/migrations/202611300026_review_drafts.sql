-- Apply after 025. Keep individual review and confirmation clients compatible.
begin;
do $$ begin
  if not exists(select 1 from private.app_installation where version='202611180025') then
    raise exception 'INSTALL_025_FIRST';
  end if;
end $$;

create table if not exists private.scan_review_receipts (
  scan_id uuid not null references public.scan_records(id) on delete cascade,
  request_id uuid not null,
  request_hash bytea not null,
  outcome jsonb not null,
  primary key(scan_id,request_id)
);
revoke all on private.scan_review_receipts from public,anon,authenticated,service_role;

create or replace function private.apply_scan_review_draft(tenant uuid, entry jsonb) returns jsonb
language plpgsql set search_path='' as $$
declare
  scan public.scan_records;
  receipt private.scan_review_receipts;
  request_uuid uuid:=(entry->>'requestId')::uuid;
  fingerprint bytea:=sha256(convert_to(entry::text,'UTF8'));
  code text:=entry->>'studentCode';
  config jsonb;
  edits integer;
  outcome jsonb;
  confirmation_issue text;
  confirmed boolean:=false;
  audit_reason constant text:='ครูตรวจเลือกคำตอบจากภาพสแกน';
begin
  select * into scan from public.scan_records
    where id=(entry->>'scanId')::uuid and school_id=tenant for update;
  if not found then raise exception 'SCAN_NOT_FOUND'; end if;
  if request_uuid is null then raise exception 'INVALID_REVIEW'; end if;
  select * into receipt from private.scan_review_receipts
    where scan_id=scan.id and request_id=request_uuid;
  if found then
    if receipt.request_hash<>fingerprint then raise exception 'REVIEW_REQUEST_CONFLICT'; end if;
    return receipt.outcome;
  end if;
  if scan.revision is distinct from (entry->>'revision')::integer then raise exception 'STALE_REVIEW'; end if;
  if scan.scan_status<>'pending_review' then raise exception 'RESULT_LOCKED'; end if;
  perform private.require_active_exam(tenant,scan.exam_id);
  if jsonb_typeof(entry->'confirm') is distinct from 'boolean'
    or jsonb_typeof(entry->'corrections') is distinct from 'array' then raise exception 'INVALID_REVIEW'; end if;
  edits:=jsonb_array_length(entry->'corrections');
  if edits>60 or (edits=0 and code is null and not (entry->>'confirm')::boolean) then raise exception 'INVALID_REVIEW'; end if;
  select config_json into config from public.exam_versions where id=scan.exam_version_id;
  if exists(select 1 from jsonb_array_elements(entry->'corrections') as edit
      where jsonb_typeof(edit->'question') is distinct from 'number'
        or edit->>'question' !~ '^([1-9]|[1-5][0-9]|60)$'
        or not (edit ? 'choice')
        or (edit->>'choice' is not null and edit->>'choice' not in ('A','B','C','D','E'))
        or (edit->>'choice'='E' and config->>'choiceCount'='4'))
    or (select count(distinct edit->>'question') from jsonb_array_elements(entry->'corrections') edit)<>edits then
    raise exception 'INVALID_CORRECTION';
  end if;
  if (select count(*) from public.detected_answers d
      join jsonb_to_recordset(entry->'corrections') as edit(question integer, choice text)
        on edit.question=d.question_number
      where d.scan_id=scan.id and edit.question<=(config->>'questionCount')::integer)<>edits then
    raise exception 'INVALID_CORRECTION';
  end if;

  -- Reuse frozen-roster/duplicate checks and the identity snapshot trigger.
  if code is not null then
    perform public.review_scan(jsonb_build_object('school_id',tenant,'scanId',scan.id,'revision',scan.revision,
      'action','identify','studentCode',code,'reason','ครูระบุตัวนักเรียนจากภาพสแกน'));
    scan.revision:=scan.revision+1;
  end if;

  if edits>0 then
    with previous as materialized (
      select d.id,d.question_number,to_jsonb(d) as old_values,edit.choice
      from public.detected_answers d
      join jsonb_to_recordset(entry->'corrections') as edit(question integer,choice text)
        on edit.question=d.question_number
      where d.scan_id=scan.id
    ), changed as (
      update public.detected_answers d set corrected_answer=p.choice,manually_corrected=true,
        correction_reason=audit_reason,corrected_by=auth.uid(),corrected_at=now()
      from previous p where d.id=p.id returning d.id
    )
    insert into public.audit_logs(school_id,actor_user_id,action,module_name,resource_type,resource_id,old_values,new_values,reason,display_message)
      select tenant,auth.uid(),'manual_correct_answer','review','scan_record',scan.id,p.old_values,
        jsonb_build_object('question',p.question_number,'choice',p.choice,'requestId',request_uuid),
        audit_reason,'แก้คำตอบและคำนวณคะแนนใหม่'
      from previous p join changed c on p.id=c.id;
  end if;

  if (entry->>'confirm')::boolean then
    -- Confirmation uses the normal scoring/publication path. A sheet still
    -- requiring review can keep its valid edits without becoming confirmed.
    begin
      perform public.review_scan(jsonb_build_object('school_id',tenant,'scanId',scan.id,'revision',scan.revision,'action','confirm'));
      confirmed:=true;
    exception when raise_exception then
      if sqlerrm not in ('IDENTITY_REQUIRED','UNRESOLVED_ANSWERS') then raise; end if;
      confirmation_issue:=sqlerrm;
    end;
  end if;
  if not confirmed and edits>0 then
    perform private.recalculate_scan(scan.id);
    if code is null then
      update public.scan_records set revision=revision+1,updated_at=now() where id=scan.id;
    end if;
  end if;

  outcome:=jsonb_strip_nulls(jsonb_build_object('scanId',scan.id,'saved',edits>0 or code is not null or confirmed,
    'confirmed',confirmed,'reason',confirmation_issue));
  if (outcome->>'saved')::boolean then
    insert into private.scan_review_receipts(scan_id,request_id,request_hash,outcome)
      values(scan.id,request_uuid,fingerprint,outcome);
  end if;
  return outcome;
end; $$;

create or replace function public.save_scan_review_batch(input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  tenant uuid:=(input->>'school_id')::uuid;
  entry jsonb;
  outcome jsonb;
  output jsonb:='[]';
begin
  if not private.owns_workspace(tenant) then raise exception 'FORBIDDEN'; end if;
  perform private.validate_confirmation_items(input);
  if (select count(distinct (item->>'scanId')::uuid) from jsonb_array_elements(input->'items') item)
    <>jsonb_array_length(input->'items') then raise exception 'INVALID_REVIEW'; end if;
  perform pg_advisory_xact_lock(hashtextextended('scan:'||tenant::text,0));
  for entry in select value from jsonb_array_elements(input->'items') loop
    begin
      outcome:=private.apply_scan_review_draft(tenant,entry);
    exception when raise_exception or invalid_text_representation or numeric_value_out_of_range then
      outcome:=jsonb_build_object('scanId',entry->>'scanId','saved',false,'confirmed',false,
        'reason',case when sqlerrm in ('STALE_REVIEW','RESULT_LOCKED','SCAN_NOT_FOUND','INVALID_CORRECTION',
          'INVALID_REVIEW','INVALID_STUDENT_CODE','STUDENT_NOT_IN_EXAM','DUPLICATE_SCAN','EXAM_DELETING',
          'EXAM_NOT_FOUND','REVIEW_REQUEST_CONFLICT') then sqlerrm else 'REVIEW_FAILED' end);
    end;
    output:=output||jsonb_build_array(outcome);
  end loop;
  return output;
end; $$;
revoke all on function private.apply_scan_review_draft(uuid,jsonb),public.save_scan_review_batch(jsonb) from public,anon,authenticated,service_role;
grant execute on function public.save_scan_review_batch(jsonb) to authenticated;
insert into private.app_installation(version) values('202611300026') on conflict do nothing;
notify pgrst,'reload schema';
commit;
