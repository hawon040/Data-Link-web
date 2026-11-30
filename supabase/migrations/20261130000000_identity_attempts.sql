-- 본인인증 확인 기록 (원인 파악용)
--   /api/identity 가 포트원에서 인증 건을 조회할 때마다 결과 코드만 남긴다.
--   이름·전화번호·생년월일·CI 등 개인정보는 저장하지 않는다. 어떤 항목이 비었는지만 true/false로 남긴다.
--   90일 지난 기록은 daily_cleanup과 별개로 직접 지워도 된다 (운영 판단).

create table private.identity_attempts (
  id              bigint generated always as identity primary key,
  user_id         uuid references auth.users (id) on delete cascade,
  result          text not null,          -- ok · underage · duplicate · mismatch · not_verified · missing_info ...
  portone_http    int,                    -- 포트원 조회 응답 코드
  portone_status  text,                   -- VERIFIED · READY · FAILED ...
  has_ci          boolean,
  has_birth       boolean,
  gender_value    text,                   -- MALE · FEMALE · OTHER · null (값 자체는 개인정보가 아닌 분류)
  phone_matched   boolean,
  created_at      timestamptz not null default now()
);
create index identity_attempts_user_idx on private.identity_attempts (user_id, created_at desc);
alter table private.identity_attempts enable row level security;

create or replace function public.log_identity_attempt(
  p_user uuid, p_result text, p_http int, p_status text,
  p_has_ci boolean, p_has_birth boolean, p_gender text, p_phone_matched boolean
) returns void language sql security definer set search_path = public as $$
  insert into private.identity_attempts
    (user_id, result, portone_http, portone_status, has_ci, has_birth, gender_value, phone_matched)
  values (p_user, p_result, p_http, p_status, p_has_ci, p_has_birth, p_gender, p_phone_matched);
$$;
revoke execute on function public.log_identity_attempt(uuid, text, int, text, boolean, boolean, text, boolean)
  from public, anon, authenticated;
grant execute on function public.log_identity_attempt(uuid, text, int, text, boolean, boolean, text, boolean)
  to service_role;
