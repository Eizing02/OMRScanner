-- Apply after 028. Supports grade-wide exams (e.g. ม.4 matching ม.4/1..ม.4/3)
-- alongside single-room exams without mutating historical rosters, prints or scores.
-- Safe to re-run (idempotent).
begin;
do $$ begin
  if not exists(select 1 from private.app_installation where version='202612010028') then
    raise exception 'INSTALL_028_FIRST';
  end if;
end $$;

create or replace function private.matches_exam_classroom(student_classroom text, target text)
returns boolean language sql immutable set search_path='' as $$
  select student_classroom is not null and target is not null and (
    student_classroom = target
    or (target ~ '^ม\.[1-6]$' and student_classroom like target || '/%')
  );
$$;

create or replace function public.validate_exam_config(input jsonb) returns void
language plpgsql set search_path='' as $$
begin
  perform public.validate_exam_structure(input);
  if not exists(
    select 1 from public.students
    where school_id=(input->>'school_id')::uuid
      and active
      and private.matches_exam_classroom(classroom_name, input->>'classroom')
  ) then
    raise exception 'CLASSROOM_NOT_IN_ROSTER';
  end if;
end; $$;

create or replace function private.freeze_exam_roster(tenant uuid,target uuid) returns void
language plpgsql security definer set search_path='' as $$
declare v public.exam_versions;
begin
  select * into v from public.exam_versions where school_id=tenant and id=target for update;
  if not found then raise exception 'EXAM_NOT_FOUND'; end if;
  if exists(select 1 from public.exam_roster_versions where school_id=tenant and exam_version_id=target) then return; end if;
  insert into public.exam_roster_versions values(tenant,v.exam_id,target,now(),'first_print');
  insert into public.exam_student_roster(school_id,exam_id,exam_version_id,student_id,student_code,prefix,first_name,last_name,classroom_name,number,provenance)
    select tenant,v.exam_id,target,id,student_code,prefix,first_name,last_name,classroom_name,number,'first_print'
    from public.students
    where school_id=tenant and active and private.matches_exam_classroom(classroom_name,v.config_json->>'classroom');
end; $$;

create or replace function public.register_omr_print(input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=(input->>'school_id')::uuid; request_uuid uuid:=(input->>'request_id')::uuid;
  serialized text:=input->>'identity_json'; snapshot jsonb; layout jsonb; version_row public.exam_versions;
  template_row public.omr_templates; job_row public.print_jobs; hash text; selection jsonb; selected_ids uuid[]; student_row public.students;
  amount integer; per_page integer; i integer; item jsonb; output_sheets jsonb;
begin
  if not private.owns_workspace(tenant) then raise exception 'FORBIDDEN'; end if;
  if serialized is null or length(serialized)>200000 then raise exception 'INVALID_PRINT_IDENTITY'; end if;
  snapshot:=serialized::jsonb; layout:=snapshot->'layout';
  version_row:=private.validate_print_layout(tenant,layout);
  perform private.validate_print_text_fit(layout);
  perform private.freeze_exam_roster(tenant,version_row.id);
  if (select count(*) from jsonb_object_keys(snapshot))<>2 or not private.print_json_matches(snapshot->'omr',private.expected_print_geometry(layout)) then raise exception 'INVALID_PRINT_GEOMETRY'; end if;
  hash:=encode(sha256(convert_to(serialized,'UTF8')),'hex');
  if input ? 'student_ids' then
    if input ? 'blank_count' or jsonb_typeof(input->'student_ids') is distinct from 'array' then raise exception 'INVALID_PRINT_SELECTION'; end if;
    select array_agg(value::uuid order by ordinality) into selected_ids from jsonb_array_elements_text(input->'student_ids') with ordinality;
    amount:=coalesce(cardinality(selected_ids),0);
    if amount<>(select count(distinct id) from unnest(selected_ids) id) then raise exception 'DUPLICATE_PRINT_STUDENT'; end if;
    selection:=jsonb_build_object('student_ids',input->'student_ids');
  else
    if jsonb_typeof(input->'blank_count') is distinct from 'number' or (input->>'blank_count')::numeric<>trunc((input->>'blank_count')::numeric) then raise exception 'INVALID_PRINT_SELECTION'; end if;
    amount:=(input->>'blank_count')::integer; selection:=jsonb_build_object('blank_count',amount);
  end if;
  if amount not between 1 and 200 then raise exception 'INVALID_PRINT_SELECTION'; end if;
  perform pg_advisory_xact_lock(hashtextextended(tenant::text||request_uuid::text,0));
  select * into job_row from public.print_jobs where school_id=tenant and request_id=request_uuid;
  if found then
    select * into template_row from public.omr_templates where id=job_row.template_id;
    if job_row.selection_json is distinct from selection or template_row.layout_hash<>hash then raise exception 'PRINT_REQUEST_CONFLICT'; end if;
  else
    -- Explicit additional personalized printing can enroll an active new student
    -- in the same room or grade; existing snapshots are never overwritten.
    if selected_ids is not null then
      insert into public.exam_student_roster(school_id,exam_id,exam_version_id,student_id,student_code,prefix,first_name,last_name,classroom_name,number,provenance)
        select tenant,version_row.exam_id,version_row.id,s.id,s.student_code,s.prefix,s.first_name,s.last_name,s.classroom_name,s.number,'explicit_print'
        from public.students s
        where s.school_id=tenant and s.id=any(selected_ids) and s.active
          and private.matches_exam_classroom(s.classroom_name,layout->>'classroom')
        on conflict(school_id,exam_version_id,student_id) do nothing;
    end if;
    if selected_ids is not null and exists(select 1 from unnest(selected_ids) selected(id) left join public.students s on s.id=selected.id and s.school_id=tenant
      where s.id is null or not private.student_in_exam(tenant,version_row.id,s.id)) then raise exception 'PRINT_STUDENT_NOT_IN_CLASS'; end if;
    select * into version_row from public.exam_versions where id=version_row.id for update;
    if version_row.published_at is null then update public.exam_versions set published_at=now(),content_hash=hash where id=version_row.id; end if;
    insert into public.omr_templates(school_id,exam_id,exam_version_id,layout_hash,set_token,identity_json,layout_json,omr_json,created_by)
      values(tenant,version_row.exam_id,version_row.id,hash,'SAS2:'||hash,serialized,layout,snapshot->'omr',auth.uid())
      on conflict(school_id,layout_hash) do nothing;
    select * into template_row from public.omr_templates where school_id=tenant and layout_hash=hash;
    insert into public.print_jobs(school_id,exam_id,exam_version_id,template_id,request_id,selection_json,sheet_count,created_by)
      values(tenant,version_row.exam_id,version_row.id,template_row.id,request_uuid,selection,amount,auth.uid()) returning * into job_row;
    per_page:=case when layout->>'paperMode'='full' then 1 else 2 end;
    for i in 1..amount loop
      if selected_ids is not null then
        select * into student_row from public.students where id=selected_ids[i] and school_id=tenant for share;
        if not found or not private.student_in_exam(tenant,version_row.id,student_row.id) then raise exception 'PRINT_STUDENT_NOT_IN_CLASS'; end if;
        select r.prefix,r.first_name,r.last_name,r.classroom_name,r.number into student_row.prefix,student_row.first_name,student_row.last_name,student_row.classroom_name,student_row.number
          from public.exam_student_roster r where r.school_id=tenant and r.exam_version_id=version_row.id and r.student_id=student_row.id;
        if private.print_line_count('ชื่อ–สกุล '||coalesce(student_row.prefix,'')||student_row.first_name||' '||student_row.last_name,
          (case when per_page=1 then 297 else 148.5 end)-24,2.8)>2 then raise exception 'PRINT_STUDENT_NAME_FIT'; end if;
      else student_row:=null; end if;
      insert into public.omr_sheets(school_id,exam_id,exam_version_id,template_id,print_job_id,student_id,student_code,full_name,classroom_name,number,page_number,slot)
        values(tenant,version_row.exam_id,version_row.id,template_row.id,job_row.id,student_row.id,student_row.student_code,
          case when student_row.id is null then null else coalesce(student_row.prefix,'')||student_row.first_name||' '||student_row.last_name end,
          student_row.classroom_name,student_row.number,((i-1)/per_page)+1,(i-1)%per_page);
    end loop;
    insert into public.audit_logs(school_id,actor_user_id,action,module_name,resource_type,resource_id,new_values,display_message)
      values(tenant,auth.uid(),'generate_omr_sheet','omr','print_job',job_row.id,jsonb_build_object('template_id',template_row.id,'sheet_count',amount,'personalized',selected_ids is not null),
        'ลงทะเบียนชุดกระดาษคำตอบและแม่แบบแบบไม่เปลี่ยนย้อนหลัง');
  end if;
  select jsonb_agg(jsonb_build_object('instanceId',s.id,'studentId',s.student_id,'studentCode',s.student_code,'fullName',s.full_name,'classroom',s.classroom_name,'number',s.number,'page',s.page_number,'slot',s.slot) order by s.page_number,s.slot)
    into output_sheets from public.omr_sheets s where s.print_job_id=job_row.id;
  return jsonb_build_object('jobId',job_row.id,'templateUuid',template_row.id,'layoutHash',template_row.layout_hash,'setToken',template_row.set_token,
    'layout',template_row.layout_json,'omr',template_row.omr_json,'sheets',output_sheets);
end; $$;

create or replace function private.workspace_read_model_v016(input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=(input->>'school_id')::uuid; wanted text:=input->>'view'; target uuid:=(input->>'examId')::uuid;
  requested_scan uuid:=(input->>'id')::uuid; page_no integer:=coalesce((input->>'page')::integer,0); page_size integer:=coalesce((input->>'limit')::integer,50);
  search text:=coalesce(input->>'query',''); state text:=coalesce(input->>'status','needs_review'); total integer; counts jsonb; rows jsonb;
  scan public.scan_records; result public.exam_results; version public.exam_versions; classes jsonb;
begin
  if not private.can_read_workspace(tenant) then raise exception 'FORBIDDEN'; end if;
  if wanted not in ('summary','queue','detail','results','exam_roster') or page_no not between 0 and 20000 or page_size not between 1 and 2000 or length(search)>100 then raise exception 'INVALID_ROSTER_QUERY'; end if;
  if target is not null and not exists(select 1 from public.exams where school_id=tenant and id=target) then raise exception 'EXAM_NOT_FOUND'; end if;
  if wanted='summary' then
    select coalesce(jsonb_agg(jsonb_build_object('name',classroom_name,'count',amount) order by classroom_name),'[]') into classes
      from (select classroom_name,count(*) amount from public.students where school_id=tenant and active group by classroom_name) c;
    select coalesce(jsonb_agg(jsonb_build_object('id',e.id,'scanned',(select count(*) from public.exam_results r where r.school_id=tenant and r.exam_id=e.id and r.status<>'rejected'),
      'reviewCount',(select count(*) from public.exam_results r where r.school_id=tenant and r.exam_id=e.id and r.status='pending_review'),
      'students',case when exists(select 1 from public.exam_roster_versions rv where rv.exam_version_id=v.id) then
        (select count(*) from public.exam_student_roster er where er.school_id=tenant and er.exam_version_id=v.id)
        else (select count(*) from public.students st where st.school_id=tenant and st.active and private.matches_exam_classroom(st.classroom_name,v.config_json->>'classroom')) end)), '[]') into rows
      from public.exams e join lateral(select * from public.exam_versions where exam_id=e.id order by version_no desc limit 1) v on true where e.school_id=tenant;
    return jsonb_build_object('activeCount',(select count(*) from public.students where school_id=tenant and active),'classrooms',classes,
      'reviewCount',(select count(*) from public.exam_results where school_id=tenant and status='pending_review'),'exams',rows,
      'recentReviews',coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'examId',s.exam_id,'studentCode',coalesce(s.student_identity->>'studentCode',''),
        'name',coalesce(s.student_identity->>'name','ยังไม่ระบุนักเรียน'),'classroom',coalesce(s.student_identity->>'classroom',''),
        'status','needs_review','reason',case when s.student_id is null then 'ตรวจรหัสนักเรียน' else 'รอยืนยันคะแนน' end))
        from (select * from public.scan_records where school_id=tenant and scan_status='pending_review' order by created_at desc,id limit 3) s),'[]'::jsonb));
  elsif wanted='detail' then
    select * into scan from public.scan_records where id=requested_scan and school_id=tenant;
    if not found then raise exception 'SCAN_NOT_FOUND'; end if;
    select * into result from public.exam_results where scan_id=scan.id;
    select * into version from public.exam_versions where id=scan.exam_version_id;
    return jsonb_build_object('review',private.scan_review_json(scan,result,version),'version',version.config_json||jsonb_build_object('id',version.exam_id,'version',version.version_no,'updatedAt',version.created_at,'stage',4,'scanned',0,'students',0,'reviewCount',0,'archived',false));
  elsif wanted='exam_roster' then
    select * into version from public.exam_versions where school_id=tenant and exam_id=target and (input->>'version' is null or version_no=(input->>'version')::integer) order by version_no desc limit 1;
    if not found then raise exception 'EXAM_NOT_FOUND'; end if;
    if exists(select 1 from public.exam_roster_versions where school_id=tenant and exam_version_id=version.id) then
      select coalesce(jsonb_agg(jsonb_build_object('id',r.student_id,'student_code',r.student_code,'prefix',r.prefix,'first_name',r.first_name,'last_name',r.last_name,
        'full_name',r.prefix||r.first_name||' '||r.last_name,'classroom_name',r.classroom_name,'number',r.number)
        order by substring(r.classroom_name from '^ม\.([0-9]+)')::integer nulls last,
          nullif(split_part(r.classroom_name,'/',2),'')::integer nulls last,
          r.classroom_name,r.number nulls last,r.student_code),'[]') into rows
        from public.exam_student_roster r where r.school_id=tenant and r.exam_version_id=version.id;
    else
      select coalesce(jsonb_agg(to_jsonb(s)
        order by substring(s.classroom_name from '^ม\.([0-9]+)')::integer nulls last,
          nullif(split_part(s.classroom_name,'/',2),'')::integer nulls last,
          s.classroom_name,s.number nulls last,s.student_code),'[]') into rows
        from public.students s
        where school_id=tenant and active and private.matches_exam_classroom(s.classroom_name,version.config_json->>'classroom');
    end if;
    return jsonb_build_object('students',rows,'total',jsonb_array_length(rows),'examVersion',version.version_no);
  end if;
  select jsonb_build_object('needs_review',count(*) filter(where scan_status='pending_review'),'verified',count(*) filter(where scan_status='confirmed'),'voided',count(*) filter(where scan_status='rejected'))
    into counts from public.scan_records where school_id=tenant and (target is null or exam_id=target);
  if wanted='queue' and state not in ('needs_review','verified','voided') then raise exception 'INVALID_ROSTER_QUERY'; end if;
  select count(*) into total from public.scan_records s where s.school_id=tenant and (target is null or s.exam_id=target)
    and (case s.scan_status when 'confirmed' then 'verified' when 'rejected' then 'voided' else 'needs_review' end=state or wanted='results' and state='all' and s.scan_status<>'rejected')
    and (search='' or position(lower(search) in lower(coalesce(s.student_identity->>'studentCode','')||' '||coalesce(s.student_identity->>'name','')))>0);
  select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'examId',s.exam_id,'examVersion',v.version_no,'studentCode',coalesce(s.student_identity->>'studentCode',''),
    'name',coalesce(s.student_identity->>'name','ยังไม่ระบุนักเรียน'),'classroom',coalesce(s.student_identity->>'classroom',v.config_json->>'classroom'),
    'number',s.student_identity->'number','status',case s.scan_status when 'confirmed' then 'verified' when 'rejected' then 'voided' else 'needs_review' end,
    'reason',case when s.student_id is null then 'ตรวจรหัสนักเรียน' when r.uncertain_count>0 then 'มีคำตอบที่ต้องตรวจ' else 'รอยืนยันคะแนน' end,
    'score',r.score,'maxScore',r.max_score,'percent',r.percent,'passed',r.passed) order by s.created_at desc,s.id),'[]') into rows
    from (select * from public.scan_records s where s.school_id=tenant and (target is null or s.exam_id=target)
      and (case s.scan_status when 'confirmed' then 'verified' when 'rejected' then 'voided' else 'needs_review' end=state or wanted='results' and state='all' and s.scan_status<>'rejected')
      and (search='' or position(lower(search) in lower(coalesce(s.student_identity->>'studentCode','')||' '||coalesce(s.student_identity->>'name','')))>0)
      order by s.created_at desc,s.id limit page_size offset page_no*page_size) s
    join public.exam_results r on r.scan_id=s.id join public.exam_versions v on v.id=s.exam_version_id;
  return jsonb_build_object('items',rows,'total',total,'counts',counts,'page',page_no,'limit',page_size);
end; $$;

create or replace function private.exam_review_progress(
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
    select s.student_id, s.student_code, s.classroom_name, s.number, s.prefix||s.first_name||' '||s.last_name name
    from roster_scope v join public.exam_student_roster s on s.exam_version_id=v.id
    where s.school_id=tenant and s.exam_id=target and v.source<>'current'
    union all
    select s.id, s.student_code, s.classroom_name, s.number, s.prefix||s.first_name||' '||s.last_name
    from roster_scope v join public.students s on private.matches_exam_classroom(s.classroom_name,v.classroom)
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
      and (search='' or strpos(lower(s.student_code||' '||s.name||' '||s.classroom_name),lower(search))>0)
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
      'studentCode',s.student_code,'classroom',s.classroom_name,'number',s.number,'name',s.name,'status',s.state,'scanId',s.scan_id,
      'hasRejected',s.state='missing' and exists(select 1 from public.exam_results r
        where r.school_id=tenant and r.exam_id=target and r.student_id=s.student_id and r.status='rejected'))
      order by substring(s.classroom_name from '^ม\.([0-9]+)')::integer nulls last,
        nullif(split_part(s.classroom_name,'/',2),'')::integer nulls last,
        s.classroom_name,s.number nulls last,s.student_code,s.student_id)
      from (select * from filtered
        order by substring(classroom_name from '^ม\.([0-9]+)')::integer nulls last,
          nullif(split_part(classroom_name,'/',2),'')::integer nulls last,
          classroom_name,number nulls last,student_code,student_id
        limit page_size offset page_no*page_size) s),'[]'::jsonb))
    from roster_scope v cross join counts c;
$$;

revoke all on function private.matches_exam_classroom(text,text),
  public.validate_exam_config(jsonb),
  private.freeze_exam_roster(uuid,uuid),
  private.workspace_read_model_v016(jsonb),
  private.exam_review_progress(uuid,uuid,integer,integer,text,text)
  from public,anon,authenticated,service_role;
revoke all on function public.register_omr_print(jsonb) from public,anon;
grant execute on function public.register_omr_print(jsonb) to authenticated;

insert into private.app_installation(version) values('202612020029') on conflict (version) do nothing;
notify pgrst,'reload schema';
commit;
