-- Apply once after 027. Use the same roster and result match for the totals
-- on exam cards and the paginated list of students.
begin;
do $$ begin
  if not exists(select 1 from private.app_installation where version='202611300027') then
    raise exception 'INSTALL_027_FIRST';
  end if;
end $$;

create function private.exam_review_progress(
  tenant uuid, target uuid, page_no integer, page_size integer, filter_state text, search text
) returns jsonb language sql stable set search_path='' as $$
  with roster_scope as materialized (
    select v.id, v.version_no, v.config_json->>'classroom' classroom,
      case when f.exam_version_id is null then 'current'
        when f.provenance='legacy_backfill' then 'legacy'
        else 'frozen' end source
    from public.exam_versions v
    left join public.exam_roster_versions f on f.school_id=v.school_id and f.exam_version_id=v.id
    where v.school_id=tenant and v.exam_id=target
    order by (f.exam_version_id is not null) desc, v.version_no desc
    limit 1
  ), roster as (
    select s.student_id, s.student_code, s.number, s.prefix||s.first_name||' '||s.last_name name
    from roster_scope v join public.exam_student_roster s on s.exam_version_id=v.id
    where s.school_id=tenant and s.exam_id=target and v.source<>'current'
    union all
    select s.id, s.student_code, s.number, s.prefix||s.first_name||' '||s.last_name
    from roster_scope v join public.students s on s.classroom_name=v.classroom
    where s.school_id=tenant and s.active and v.source='current'
  ), matched as materialized (
    select s.*, r.scan_id,
      case r.status when 'confirmed' then 'verified'
        when 'pending_review' then 'needs_review' else 'missing' end state
    from roster s left join public.exam_results r on r.school_id=tenant and r.exam_id=target
      and r.student_id=s.student_id and r.status<>'rejected'
  ), filtered as materialized (
    select * from matched s where page_size>0
      and (filter_state='all' or filter_state='verified' and s.state='verified'
        or filter_state='needs_review' and s.state<>'verified')
      and (search='' or strpos(lower(s.student_code||' '||s.name),lower(search))>0)
  ), counts as (
    select count(*) filter (where state='verified') confirmed,
      count(*) filter (where state='needs_review') pending,
      count(*) filter (where state='missing') missing from matched
  ), unidentified as materialized (
    select r.scan_id, r.updated_at from public.exam_results r
    where r.school_id=tenant and r.exam_id=target and r.status='pending_review' and r.student_id is null
  )
  select jsonb_build_object('examVersion',v.version_no,'rosterSource',v.source,
    'counts',jsonb_build_object('confirmed',c.confirmed,'pending',c.pending,'missing',c.missing,
      'unidentified',(select count(*) from unidentified)),
    'unidentifiedScanId',(select scan_id from unidentified order by updated_at desc,scan_id limit 1),
    'total',(select count(*) from filtered),'page',page_no,'limit',page_size,
    'items',coalesce((select jsonb_agg(jsonb_build_object('studentId',s.student_id,
      'studentCode',s.student_code,'number',s.number,'name',s.name,'status',s.state,'scanId',s.scan_id,
      'hasRejected',s.state='missing' and exists(select 1 from public.exam_results r
        where r.school_id=tenant and r.exam_id=target and r.student_id=s.student_id and r.status='rejected'))
      order by s.number nulls last,s.student_code,s.student_id)
      from (select * from filtered order by number nulls last,student_code,student_id
        limit page_size offset page_no*page_size) s),'[]'::jsonb))
    from roster_scope v cross join counts c;
$$;

-- Retain the existing read model for older clients and unchanged query kinds.
alter function public.get_workspace_read_model(jsonb) rename to workspace_read_model_v016;
alter function public.workspace_read_model_v016(jsonb) set schema private;
revoke all on function private.workspace_read_model_v016(jsonb),
  private.exam_review_progress(uuid,uuid,integer,integer,text,text) from public,anon,authenticated,service_role;

create function public.get_workspace_read_model(input jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare tenant uuid:=(input->>'school_id')::uuid; target uuid:=(input->>'examId')::uuid;
  wanted text:=input->>'view'; base jsonb; rows jsonb; progress jsonb;
  filter_state text:=coalesce(input->>'status','needs_review'); search text:=btrim(coalesce(input->>'query',''));
  page_no integer:=coalesce((input->>'page')::integer,0); page_size integer:=coalesce((input->>'limit')::integer,50);
begin
  if not private.can_read_workspace(tenant) then raise exception 'FORBIDDEN'; end if;
  if wanted='exam_progress' then
    if target is null or page_no not between 0 and 20000 or page_size not between 1 and 100
      or filter_state not in ('needs_review','verified','all') or length(search)>100
      then raise exception 'INVALID_ROSTER_QUERY'; end if;
    progress:=private.exam_review_progress(tenant,target,page_no,page_size,filter_state,search);
    if progress is null then raise exception 'EXAM_NOT_FOUND'; end if;
    return progress;
  end if;
  if wanted='detail' and target is not null and not exists(select 1 from public.scan_records
    where school_id=tenant and exam_id=target and id=(input->>'id')::uuid)
    then raise exception 'SCAN_NOT_FOUND'; end if;

  base:=private.workspace_read_model_v016(input);
  if wanted='summary' then
    select coalesce(jsonb_agg(e.item||jsonb_build_object('reviewProgress',
      private.exam_review_progress(tenant,(e.item->>'id')::uuid,0,0,'all','')->'counts') order by e.position),'[]')
      into rows from jsonb_array_elements(base->'exams') with ordinality as e(item,position);
    return jsonb_set(base,'{exams}',rows);
  end if;
  return base;
end; $$;
revoke all on function public.get_workspace_read_model(jsonb) from public,anon,authenticated,service_role;
grant execute on function public.get_workspace_read_model(jsonb) to authenticated;
insert into private.app_installation(version) values('202612010028');
notify pgrst,'reload schema';
commit;
