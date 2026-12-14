import { createHash } from "node:crypto";
import { createClient as createAdmin } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { cancelPayment } from "@/lib/portone-server";
import { createClient } from "@/lib/supabase/server";

// 휴대폰 본인인증 결과 확인 → DB 저장
//   body: { identityVerificationId } (포트원 V2, KG이니시스 통합인증 · PASS)
// 응답: { result: "ok" | "underage" | "duplicate" | "need_payment" | "mismatch" | "unavailable" | "error" }
// underage·duplicate 이면 가입비(1,000원)를 포트원에서 취소하고 DB에 환불로 표시한다.
//
// 클라이언트가 보낸 값은 믿지 않고, 포트원 API로 인증 건을 직접 조회해서 판단한다.
//   GET https://api.portone.io/identity-verifications/{id}  (Authorization: PortOne {secret})
//   응답 스키마: VerifiedIdentityVerification.verifiedCustomer { birthDate(yyyy-MM-dd), gender(MALE|FEMALE|OTHER), ci, phoneNumber(숫자만) }
// 인증 번호는 iv-{계정 id}-{무작위} 형식이다 (view.tsx). 다른 계정의 인증 건을 가져다 쓰는 것을 막는다.
// 화면에 입력한 번호는 요청 body.phone 으로 받아 실제 인증한 번호와 비교한다.

type Verified = { birthDate: string; gender: "M" | "F"; ci: string };
// 실패 이유를 나눠서 돌려준다 (화면에서 원인을 알 수 있게, 개인정보는 넣지 않음)
type Failure =
  | "mismatch"
  | "unavailable"
  | "portone_auth"
  | "not_found"
  | "not_verified"
  | "uid_mismatch"
  | "missing_info"
  | "need_gender"
  | "portone_error";

// 원인 파악용 기록 (개인정보 없이 상태·항목 유무만) → private.identity_attempts
type Diag = {
  http?: number;
  status?: string;
  hasCi?: boolean;
  hasBirth?: boolean;
  gender?: string | null;
  phoneMatched?: boolean;
};

async function fetchPortOne(
  id: string,
  userId: string,
  inputPhone: string | null,
  inputGender: "M" | "F" | null,
  diag: Diag,
): Promise<Verified | Failure> {
  const secret = process.env.PORTONE_API_SECRET;
  if (!secret) return "unavailable";

  const res = await fetch(`https://api.portone.io/identity-verifications/${encodeURIComponent(id)}`, {
    headers: { Authorization: `PortOne ${secret}` },
    cache: "no-store",
  });
  diag.http = res.status;
  if (res.status === 401 || res.status === 403) return "portone_auth";
  if (res.status === 404) return "not_found";
  if (!res.ok) return "portone_error";
  const body = await res.json();
  diag.status = typeof body.status === "string" ? body.status : undefined;
  if (body.status !== "VERIFIED" || !body.verifiedCustomer) return "not_verified";

  // 이 계정에서 시작한 인증인지: 인증 번호 앞부분(iv-{계정 id})으로 확인한다.
  // KG이니시스 통합인증은 customData를 결과에 돌려주지 않는 경우가 있어 customData는 예전 번호 형식일 때만 본다.
  let custom: { uid?: unknown; phone?: unknown } = {};
  try {
    const raw = body.customData;
    custom = typeof raw === "string" ? JSON.parse(raw) : (raw ?? {});
  } catch {}
  const ownsId = id.startsWith(`iv-${userId.replace(/-/g, "")}-`) || custom.uid === userId;
  if (!ownsId) return "uid_mismatch";

  const c = body.verifiedCustomer;
  diag.hasCi = Boolean(c.ci);
  diag.hasBirth = Boolean(c.birthDate);
  diag.gender = typeof c.gender === "string" ? c.gender : null;
  // 화면에 입력한 번호와 실제 인증한 번호가 같은지 (입력값이 없으면 건너뜀 — 인증 자체는 PASS가 본인 확인)
  const expected = inputPhone ?? (typeof custom.phone === "string" ? custom.phone : null);
  diag.phoneMatched = expected ? c.phoneNumber === expected : undefined;
  if (expected && c.phoneNumber !== expected) return "mismatch";
  // 만 19세 확인·중복 가입 방지에 쓰므로 생년월일·CI는 인증 결과에 꼭 있어야 한다
  if (!c.ci || !c.birthDate) return "missing_info";
  // 성별: 인증기관이 주면 그 값, 아니면 사용자가 고른 값 (KG이니시스 통합인증은 성별을 주지 않음 — 2026-12-14 결정)
  const gender = c.gender === "FEMALE" ? "F" : c.gender === "MALE" ? "M" : inputGender;
  if (!gender) return "need_gender";

  return { birthDate: c.birthDate, gender, ci: c.ci };
}

export async function POST(req: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ result: "error" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  if (typeof body.identityVerificationId !== "string") {
    return NextResponse.json({ result: "error" }, { status: 400 });
  }
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return NextResponse.json({ result: "error" }, { status: 500 });
  const admin = createAdmin(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey, {
    auth: { persistSession: false },
  });

  const diag: Diag = {};
  const log = (result: string) =>
    admin.rpc("log_identity_attempt", {
      p_user: user.id,
      p_result: result,
      p_http: diag.http ?? null,
      p_status: diag.status ?? null,
      p_has_ci: diag.hasCi ?? null,
      p_has_birth: diag.hasBirth ?? null,
      p_gender: diag.gender ?? null,
      p_phone_matched: diag.phoneMatched ?? null,
    });

  const inputPhone = typeof body.phone === "string" && /^\d{10,11}$/.test(body.phone) ? body.phone : null;
  const inputGender = body.gender === "M" || body.gender === "F" ? body.gender : null;
  const verified = await fetchPortOne(body.identityVerificationId, user.id, inputPhone, inputGender, diag);
  if (typeof verified === "string") {
    await log(verified);
    return NextResponse.json({ result: verified }, { status: verified === "unavailable" ? 503 : 400 });
  }

  // CI 원문은 저장하지 않고 해시만 보관 (중복 가입 방지용)
  const ciHash = createHash("sha256").update(verified.ci).digest("hex");
  const { data, error } = await admin.rpc("complete_identity", {
    p_user: user.id,
    p_birth: verified.birthDate,
    p_gender: verified.gender,
    p_ci_hash: ciHash,
  });
  if (error) {
    await log("db_error");
    return NextResponse.json({ result: "error" }, { status: 500 });
  }
  await log(data as string);

  // 만 19세 미만이거나 이미 가입된 휴대폰이면 가입비를 환불한다 (포트원 취소가 성공했을 때만 DB에 환불 표시)
  if (data === "underage" || data === "duplicate") {
    const { data: paymentId } = await admin.rpc("signup_payment_to_refund", { p_user: user.id });
    if (typeof paymentId === "string") {
      const reason = data === "underage" ? "만 19세 미만 가입 불가" : "이미 가입된 휴대폰";
      if (await cancelPayment(paymentId, `RANPICK 가입비 자동 환불: ${reason}`)) {
        await admin.rpc("refund_signup_payment", { p_user: user.id });
      }
    }
  }

  // 가입 첫 화면(02)에서 받은 약관 동의 시각을 프로필에 기록
  if (data === "ok") {
    const agreedAt = user.user_metadata?.terms_agreed_at;
    await admin
      .from("profiles")
      .update({ terms_agreed_at: typeof agreedAt === "string" ? agreedAt : new Date().toISOString() })
      .eq("id", user.id)
      .is("terms_agreed_at", null);
  }
  return NextResponse.json({ result: data as string });
}
