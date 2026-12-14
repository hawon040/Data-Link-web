"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Card, Headline, Screen } from "@/components/screen";
import { BlockButton } from "@/components/ui";
import { formatPhone, identityVerificationIdFor, isPhone, recallGender, recallPhone, rememberGender, rememberPhone } from "@/lib/phone";

// Figma 33 · 휴대폰 인증 분기 (13:83)
// 포트원 V2 · KG이니시스 통합인증 창 → /api/identity 가 포트원에서 결과를 직접 조회하고 자동 분기
// 인증 수단은 PASS(통신사)로 고정. 생년월일(만 19세)·CI(중복 가입)는 인증 결과를 쓴다.
// 성별은 KG이니시스 통합인증이 돌려주지 않아 사용자가 고른 값을 쓴다 (2026-12-14 결정, 인증기관이 성별을 주면 그 값이 우선).
// 만 19세 판정은 인증 결과의 생년월일로 DB(complete_identity)가 한다. 번호는 저장하지 않고, 인증한 번호와 같은지만 서버가 확인한다.

export const IDENTITY_ERRORS: Record<string, string> = {
  duplicate: "이미 다른 계정으로 인증된 휴대폰이에요. 결제한 가입비는 자동으로 환불돼요.",
  mismatch: "입력한 번호와 인증한 휴대폰 번호가 달라요.",
  unavailable: "본인인증 서비스를 준비 중이에요. 잠시 후 다시 시도해 주세요.",
  need_payment: "가입비 결제를 먼저 마쳐 주세요.",
  portone_auth: "인증 확인 서버 설정 오류예요(포트원 키). 운영자에게 알려 주세요.",
  not_found: "인증 기록을 찾지 못했어요. 다시 시도해 주세요.",
  not_verified: "본인인증이 완료되지 않았어요. 다시 시도해 주세요.",
  uid_mismatch: "다른 계정에서 시작한 인증이에요. 다시 시도해 주세요.",
  missing_info: "인증 결과에 생년월일 정보가 없어요. PASS(통신사) 인증으로 다시 시도해 주세요.",
  need_gender: "성별을 골라 주세요.",
  portone_error: "인증 확인 중 오류가 났어요. 잠시 뒤 다시 시도해 주세요.",
};

export default function PhoneView({ userId, preview = false }: { userId?: string; preview?: boolean }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [phone, setPhone] = useState("");
  const phoneValid = isPhone(phone);
  const [gender, setGender] = useState<"M" | "F" | null>(null);
  // 가입비 결제 때 입력한 번호로 미리 채움
  useEffect(() => {
    const saved = recallPhone();
    if (saved) setPhone(saved);
    const g = recallGender();
    if (g) setGender(g);
  }, []);

  async function verify() {
    if (preview) return router.push("/preview/14");
    const storeId = process.env.NEXT_PUBLIC_PORTONE_STORE_ID;
    const channelKey = process.env.NEXT_PUBLIC_PORTONE_CHANNEL_KEY;
    if (!storeId || !channelKey || !userId) return setError(IDENTITY_ERRORS.unavailable);

    if (!gender) return setError("성별을 골라 주세요.");
    setError(null);
    setBusy(true);
    rememberGender(gender);
    try {
      const PortOne = await import("@portone/browser-sdk/v2");
      // 인증 번호에 계정 id를 넣는다: KG이니시스 통합인증은 customData를 결과에 돌려주지 않아서
      // 서버가 이 번호로 '이 계정에서 시작한 인증'인지 확인한다 (/api/identity)
      const id = identityVerificationIdFor(userId);
      rememberPhone(phone);
      const res = await PortOne.requestIdentityVerification({
        storeId,
        channelKey,
        identityVerificationId: id,
        customer: { phoneNumber: phone },
        customData: JSON.stringify({ uid: userId, phone }),
        bypass: { inicisUnified: { flgFixedUser: "N", directAgency: "PASS", FRGNDInfo: "N" } },
        redirectUrl: `${window.location.origin}/signup/phone/complete`,
      });
      if (!res || res.code !== undefined) {
        setError("본인인증이 취소됐거나 실패했어요.");
        return;
      }
      const r = await fetch("/api/identity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identityVerificationId: id, phone, gender }),
      });
      const { result } = await r.json().catch(() => ({ result: "error" }));
      if (result === "ok") router.push("/signup/verified");
      else if (result === "underage") router.push("/signup/age-limit");
      else if (result === "need_payment") router.push("/signup/pay");
      else setError(IDENTITY_ERRORS[result] ?? "인증을 확인하지 못했어요. 다시 시도해 주세요.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen
      title="휴대폰 본인 인증"
      badge="19+"
      backHref="/signup"
      footer={
        <BlockButton onClick={verify} disabled={busy || !phoneValid || !gender}>
          휴대폰으로 인증하기
        </BlockButton>
      }
    >
      <Headline
        step="02 / 03  성인 확인"
        size={25}
        title={
          <>
            본인 명의 휴대폰으로
            <br />
            인증해주세요
          </>
        }
        desc={
          <span className="text-[13px]">
            인증 결과로 만 19세 이상 여부를 확인합니다.
            <br />
            결과에 따라 자동으로 다음 단계로 이동해요.
          </span>
        }
      />
      <Card className="mt-[45px] pt-3 pb-[18px]">
        <label className="block">
          <span className="block text-[12px] font-medium text-muted">휴대폰 번호</span>
          <input
            type="tel"
            inputMode="numeric"
            autoComplete="tel-national"
            placeholder="010-0000-0000"
            maxLength={13}
            value={formatPhone(phone)}
            onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(0, 11))}
            className="mt-[14px] w-full bg-transparent text-[16px] font-medium placeholder:text-ink/40 focus:outline-none"
          />
        </label>
      </Card>
      {phone.length >= 10 && !phoneValid && (
        <p className="mt-2 text-[12px] text-alert">휴대폰 번호를 다시 확인해 주세요.</p>
      )}
      <div className="mt-4">
        <span className="block text-[12px] font-medium text-muted">성별 (가입 후 바꿀 수 없어요)</span>
        <div role="radiogroup" aria-label="성별" className="mt-2 flex gap-[10px]">
          {(
            [
              ["M", "남성"],
              ["F", "여성"],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={gender === v}
              onClick={() => setGender(v)}
              className={`h-[44px] flex-1 rounded-[12px] border border-ink text-[14px] font-bold ${
                gender === v ? "bg-ink text-paper" : "bg-card"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-3 text-[12px] text-muted">PASS(통신사) 인증 창이 열려요. 입력한 번호로 인증해 주세요.</p>
      <p className="mt-1 text-[12px] text-muted">
        휴대폰 PASS 앱에 ‘PASS인증서’가 있어야 해요. 없으면 PASS 앱에서 먼저 발급해 주세요.
      </p>
      {error && <p className="mt-3 text-[12px] text-alert">{error}</p>}
    </Screen>
  );
}
