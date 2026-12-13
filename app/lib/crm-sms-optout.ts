import { supabase } from "@/app/lib/supabase";

/** 센터의 무료수신거부 번호(080-…). 없으면 null → 자동 첨부하지 않는다 */
export async function loadSmsOptoutNumber(centerId: number): Promise<string | null> {
  const { data } = await supabase.from("crm_centers").select("sms_optout_number").eq("id", centerId).maybeSingle();
  return ((data as { sms_optout_number?: string | null } | null)?.sms_optout_number ?? "").trim() || null;
}
