import { createHash } from "node:crypto";
import { pool } from "./db";
import { getFleetWaGatewayStatus, normalizeFleetPhone, sendFleetWa } from "./wa-gateway-client";

type ReminderRow = {
  id: number;
  driver_name: string;
  driver_phone: string | null;
  vehicle_plate: string | null;
  outstanding_amount: string | number;
  prior_day: string;
  prior_day_fee: string | null;
  prior_day_deduction: string | null;
};

export type FleetReminderSweepResult = {
  companyId: number;
  eligible: number;
  sent: number;
  failed: number;
  skippedSuppressed: number;
  skippedNoPhone: number;
  lastError?: string | null;
  senderDevice?: string | null;
  deviceStatus?: string | null;
};

function formatIdr(value: unknown): string {
  return new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  }).format(Number(value) || 0);
}

async function ensureFleetReminderTables() {
  const result = await pool.query<{
    fleet_settings: string | null;
    fleet_wa_worker_state: string | null;
  }>(`
    select
      to_regclass('public.fleet_settings')::text as fleet_settings,
      to_regclass('public.fleet_wa_worker_state')::text as fleet_wa_worker_state
  `);

  const row = result.rows[0];
  const missing = [
    !row?.fleet_settings ? "fleet_settings" : null,
    !row?.fleet_wa_worker_state ? "fleet_wa_worker_state" : null,
  ].filter(Boolean);

  if (missing.length) {
    throw new Error(`Fleet reminder schema belum siap: ${missing.join(", ")}`);
  }
}

async function updateWorkerState(companyId: number, patch: {
  tick?: boolean;
  attempt?: boolean;
  success?: boolean;
  senderDevice?: string | null;
  deviceStatus?: string | null;
  result?: unknown;
  error?: string | null;
}) {
  await pool.query(
    `INSERT INTO public.fleet_wa_worker_state
      (company_id,last_tick_at,last_attempt_at,last_success_at,sender_device,device_status,last_result,last_error,updated_at)
     VALUES(
       $1,
       CASE WHEN $2 THEN NOW() ELSE NULL END,
       CASE WHEN $3 THEN NOW() ELSE NULL END,
       CASE WHEN $4 THEN NOW() ELSE NULL END,
       $5,$6,$7::jsonb,$8,NOW()
     )
     ON CONFLICT(company_id) DO UPDATE SET
       last_tick_at=CASE WHEN $2 THEN NOW() ELSE fleet_wa_worker_state.last_tick_at END,
       last_attempt_at=CASE WHEN $3 THEN NOW() ELSE fleet_wa_worker_state.last_attempt_at END,
       last_success_at=CASE WHEN $4 THEN NOW() ELSE fleet_wa_worker_state.last_success_at END,
       sender_device=COALESCE($5,fleet_wa_worker_state.sender_device),
       device_status=COALESCE($6,fleet_wa_worker_state.device_status),
       last_result=COALESCE($7::jsonb,fleet_wa_worker_state.last_result),
       last_error=CASE WHEN $9 THEN $8 ELSE fleet_wa_worker_state.last_error END,
       updated_at=NOW()`,
    [
      companyId,
      Boolean(patch.tick),
      Boolean(patch.attempt),
      Boolean(patch.success),
      patch.senderDevice ?? null,
      patch.deviceStatus ?? null,
      patch.result == null ? null : JSON.stringify(patch.result),
      patch.error ?? null,
      patch.error !== undefined,
    ],
  ).catch(() => undefined);
}

function reminderMessage(row: ReminderRow): string {
  const plate = String(row.vehicle_plate ?? "").trim();
  const hasPreviousDay = row.prior_day_fee !== null && row.prior_day_deduction !== null;
  const fee = Number(row.prior_day_fee ?? 0);
  const paid = Number(row.prior_day_deduction ?? 0);
  const priorDate = new Date(row.prior_day + "T00:00:00+07:00")
    .toLocaleDateString("id-ID",{day:"numeric",month:"long",year:"numeric",timeZone:"Asia/Jakarta"});
  return [
    `Yth. Bapak/Ibu ${row.driver_name},`,
    "",
    "Pengingat pembayaran kendaraan GoCar - PT Diva Servis.",
    plate ? `Kendaraan: ${plate}` : null,
    hasPreviousDay ? `Rincian tanggal ${priorDate}:` : null,
    hasPreviousDay ? `Tagihan Harian Kendaraan: ${formatIdr(fee)}` : null,
    hasPreviousDay ? `Pembayaran melalui saldo Gojek: ${formatIdr(paid)}` : null,
    hasPreviousDay ? `Sisa Tagihan Harian: ${formatIdr(fee-paid)}` : null,
    `Total Sisa Tagihan: ${formatIdr(row.outstanding_amount)}`,
    "",
    "Mohon melakukan penyelesaian sisa kewajiban pembayaran sesuai ketentuan yang berlaku.",
    "Jika pembayaran sudah dilakukan, abaikan pesan ini dan simpan bukti pembayaran untuk verifikasi.",
    "",
    "Terima kasih.",
    "PT Diva Servis",
  ].filter(Boolean).join("\n");
}

export async function sendFleetOutstandingReminders(args: {
  companyId: number;
  actor?: string;
  suppressHours?: number;
  ids?: number[];
  sendType?: "manual" | "selected" | "auto";
  minOutstanding?: number;
  phoneOverride?: string;
  messageOverride?: string;
  oneTimeResendId?: string;
}): Promise<FleetReminderSweepResult> {
  const companyId = args.companyId;
  const suppressHours = Math.max(1, Math.min(168, Number(args.suppressHours) || 24));
  const sendType = args.sendType ?? "manual";
  const ids = Array.isArray(args.ids) ? args.ids.filter((id) => Number.isSafeInteger(id) && id > 0) : [];
  const minOutstanding = Math.max(50_000, Number(args.minOutstanding) || 0);

  const params: unknown[] = [companyId, minOutstanding];
  let idFilter = "";
  if (ids.length) {
    params.push(ids);
    idFilter = ` AND o.id = ANY($${params.length}::int[])`;
  }

  const result = await pool.query<ReminderRow & { suppressed: boolean }>(
    `SELECT o.id,o.driver_name,
            ((NOW() AT TIME ZONE 'Asia/Jakarta')::date - 1)::text AS prior_day,
            (SELECT SUM(t.amount)::text
               FROM public.fleet_transactions t
              WHERE t.company_id=o.company_id
                AND t.transaction_date=(NOW() AT TIME ZONE 'Asia/Jakarta')::date - 1
                AND LOWER(TRIM(t.driver_name))=LOWER(TRIM(o.driver_name))
                AND (NULLIF(t.vehicle_plate,'') IS NULL
                    OR UPPER(TRIM(t.vehicle_plate))=UPPER(TRIM(COALESCE(NULLIF(d.vehicle_plate,''),o.vehicle_plate))))
                AND t.transaction_type='Rental fee due'
                AND t.amount>0) AS prior_day_fee,
            (SELECT ABS(SUM(t.amount))::text
               FROM public.fleet_transactions t
              WHERE t.company_id=o.company_id
                AND t.transaction_date=(NOW() AT TIME ZONE 'Asia/Jakarta')::date - 1
                AND LOWER(TRIM(t.driver_name))=LOWER(TRIM(o.driver_name))
                AND (NULLIF(t.vehicle_plate,'') IS NULL
                    OR UPPER(TRIM(t.vehicle_plate))=UPPER(TRIM(COALESCE(NULLIF(d.vehicle_plate,''),o.vehicle_plate))))
                AND t.transaction_type='Rental fee deduction'
                AND t.amount<0) AS prior_day_deduction,
            COALESCE(NULLIF(d.phone,''),NULLIF(o.driver_phone,'')) AS driver_phone,
            COALESCE(NULLIF(d.vehicle_plate,''),NULLIF(o.vehicle_plate,'')) AS vehicle_plate,
            o.outstanding_amount,
            EXISTS (
              SELECT 1
                FROM public.fleet_wa_logs l
               WHERE l.company_id=o.company_id
                 AND l.outstanding_id=o.id
                 AND l.status='sent'
                 AND (l.sent_at AT TIME ZONE 'Asia/Jakarta')::date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date
            ) AS suppressed
       FROM public.fleet_outstanding o
       JOIN public.fleet_drivers d
         ON d.id=o.driver_id
        AND d.company_id=o.company_id::text
      WHERE o.company_id=$1
        AND o.status='open'
        AND o.outstanding_amount >= $2
        AND d.status='active'
        AND COALESCE(d.source_present_in_latest_snapshot,true)=true
        ${idFilter}
      ORDER BY o.outstanding_amount DESC,o.id`,
    params,
  );

  let sent = 0;
  let failed = 0;
  let skippedSuppressed = 0;
  let skippedNoPhone = 0;
  let lastError: string | null = null;
  let senderDevice: string | null = process.env.FLEET_WA_DEVICE_ID?.trim() || null;
  let deviceStatus: string | null = null;
  const allowOverrides = ids.length === 1;

  for (const row of result.rows) {
    const phone = normalizeFleetPhone(allowOverrides ? (args.phoneOverride ?? row.driver_phone) : row.driver_phone);
    // Single manual sends to an alternative phone should not be blocked by a
    // previous send to the registered driver; retain per-recipient suppression.
    let suppressed = row.suppressed;
    if (allowOverrides && args.phoneOverride && phone && phone !== normalizeFleetPhone(row.driver_phone)) {
      const previous = await pool.query(
        `SELECT 1 FROM public.fleet_wa_logs WHERE company_id=$1 AND outstanding_id=$2
          AND driver_phone=$3 AND status='sent'
          AND (sent_at AT TIME ZONE 'Asia/Jakarta')::date=(NOW() AT TIME ZONE 'Asia/Jakarta')::date LIMIT 1`,
        [companyId, row.id, phone],
      );
      suppressed = previous.rowCount !== 0;
    }
    if (suppressed && !args.oneTimeResendId) {
      skippedSuppressed += 1;
      continue;
    }
    if (!phone) {
      skippedNoPhone += 1;
      continue;
    }
    const message = allowOverrides && args.messageOverride?.trim()
      ? args.messageOverride.trim()
      : reminderMessage(row);
    try {
      const provider = await sendFleetWa({
        phone,
        message,
        idempotencyKey: args.oneTimeResendId ? `fleet-wa:one-time:${args.oneTimeResendId}:${row.id}` : allowOverrides && args.phoneOverride ? `fleet-wa:${companyId}:${row.id}:selected:${createHash("sha256").update(phone + "\\n" + message).digest("hex").slice(0, 18)}:${new Date().toISOString().slice(0, 13)}` : `fleet-wa:${companyId}:${row.id}:${sendType}:${sendType === "auto" ? new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10) : "manual"}`,
      });
      senderDevice = provider.senderDevice ?? senderDevice;
      deviceStatus = provider.deviceStatus ?? deviceStatus;
      await pool.query(
        `INSERT INTO public.fleet_wa_logs
          (company_id,outstanding_id,driver_name,driver_phone,vehicle_plate,outstanding_amount,message,sent_by,send_type,status,sender_device,provider_message_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'sent',$10,$11)`,
        [companyId,row.id,row.driver_name,phone,row.vehicle_plate,row.outstanding_amount,message,args.actor ?? "system",sendType,senderDevice,provider.messageId],
      );
      await pool.query(
        `UPDATE public.fleet_outstanding
            SET last_wa_sent_at=NOW(),is_notified=true,updated_at=NOW()
          WHERE id=$1 AND company_id=$2`,
        [row.id,companyId],
      );
      sent += 1;
    } catch (error) {
      failed += 1;
      lastError = error instanceof Error ? error.message : String(error);
      await pool.query(
        `INSERT INTO public.fleet_wa_logs
          (company_id,outstanding_id,driver_name,driver_phone,vehicle_plate,outstanding_amount,message,sent_by,send_type,status,sender_device,error_detail)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'failed',$10,$11)`,
        [companyId,row.id,row.driver_name,phone,row.vehicle_plate,row.outstanding_amount,message,args.actor ?? "system",sendType,senderDevice,lastError],
      ).catch(() => undefined);
    }
  }

  return {
    companyId,
    eligible: result.rows.length,
    sent,
    failed,
    skippedSuppressed,
    skippedNoPhone,
    lastError,
    senderDevice,
    deviceStatus,
  };
}

export async function runFleetAutoReminderSweep(): Promise<FleetReminderSweepResult[]> {
  await ensureFleetReminderTables();
  const nowWib = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const hourWib = nowWib.getUTCHours();
  const dateWib = nowWib.toISOString().slice(0,10);

  const settings = await pool.query<{
    company_id: number;
    auto_blast_hour: number | null;
    auto_blast_last_run: string | Date | null;
    last_attempt_at: string | Date | null;
    last_error: string | null;
  }>(
    `SELECT s.company_id,s.auto_blast_hour,s.auto_blast_last_run,w.last_attempt_at,w.last_error
       FROM public.fleet_settings s
       LEFT JOIN public.fleet_wa_worker_state w ON w.company_id=s.company_id
      WHERE s.auto_blast_enabled=true`,
  );

  for (const row of settings.rows) {
    await updateWorkerState(Number(row.company_id), { tick: true });
  }

  const output: FleetReminderSweepResult[] = [];
  for (const row of settings.rows) {
    const companyId = Number(row.company_id);
    const configuredHour = Number(row.auto_blast_hour ?? 8);
    const lastRunDate = row.auto_blast_last_run
      ? new Date(new Date(row.auto_blast_last_run).getTime() + 7 * 3600000).toISOString().slice(0, 10)
      : null;

    // One-time catch-up on 9 Oct at 16:00 WIB; normal 08:00 resumes tomorrow.
    const catchup = dateWib === "2026-10-09" && hourWib >= 16;
    const lastRunHour = row.auto_blast_last_run
      ? Number(new Intl.DateTimeFormat("en-GB", {timeZone:"Asia/Jakarta",hour:"2-digit",hourCycle:"h23"}).format(new Date(row.auto_blast_last_run)))
      : -1;
    if (hourWib < configuredHour || (lastRunDate === dateWib && (!catchup || lastRunHour >= 16))) continue;

    const lastAttemptMs = row.last_attempt_at ? new Date(row.last_attempt_at).getTime() : 0;
    const retryBackoffMs = row.last_error?.startsWith('WA Fleet belum siap') ? 5 * 60 * 1000 : 30 * 60 * 1000;
    if (lastAttemptMs && Date.now() - lastAttemptMs < retryBackoffMs) continue;

    // A fresh driver snapshot alone cannot prove the H-1 transactions were imported.
    // Fail closed when the H-1 report is missing, partial, or belongs to another company.
    const freshSync = await pool.query<{ id: string }>(
      `SELECT j.id FROM public.fleet_gojek_sync_jobs j
        WHERE j.company_id=$1 AND j.status='succeeded'
          AND j.result->>'exportType'='driver_snapshot'
          AND (j.finished_at AT TIME ZONE 'Asia/Jakarta')::date =
              (NOW() AT TIME ZONE 'Asia/Jakarta')::date
          AND EXISTS (
            SELECT 1 FROM public.fleet_reports r
            JOIN public.fleet_transactions t ON t.report_id=r.id AND t.company_id=r.company_id
            WHERE r.company_id=$1 AND r.report_type='gojek_driver'
              AND r.status='done' AND r.error_count=0 AND r.row_count>0
              AND (r.created_at AT TIME ZONE 'Asia/Jakarta')::date =
                  (NOW() AT TIME ZONE 'Asia/Jakarta')::date
              AND t.transaction_date::date =
                  (NOW() AT TIME ZONE 'Asia/Jakarta')::date - 1
          )
        ORDER BY j.finished_at DESC LIMIT 1`,
      [companyId],
    );
    if (!freshSync.rowCount) {
      await updateWorkerState(companyId, {
        error: 'Reminder ditunda: snapshot driver hari ini atau transaksi Gojek H-1 belum terverifikasi lengkap. Tidak mengirim dengan data lama.',
      });
      continue;
    }
    const wa = await getFleetWaGatewayStatus().catch(() => null);
    const waReady = Boolean(
      wa?.configured &&
      wa?.gatewayHealthy &&
      wa?.deviceId &&
      wa?.deviceStatus === "ONLINE"
    );
    if (!waReady) {
      await updateWorkerState(companyId, {
        attempt: true,
        senderDevice: wa?.deviceId ?? null,
        deviceStatus: wa?.deviceStatus ?? null,
        error: `WA Fleet belum siap (gateway=${wa?.gatewayStatus ?? "UNREACHABLE"}, device=${wa?.deviceId ?? "belum diset"}, status=${wa?.deviceStatus ?? "UNKNOWN"}).`,
      });
      continue;
    }

    await updateWorkerState(companyId, {
      attempt: true,
      senderDevice: wa?.deviceId ?? null,
      deviceStatus: wa?.deviceStatus ?? null,
      error: null,
    });

    const claimed = await pool.query(
      `UPDATE public.fleet_settings
          SET auto_blast_last_run=NOW(),updated_at=NOW()
        WHERE company_id=$1
          AND auto_blast_enabled=true
          AND (
            auto_blast_last_run IS NULL
            OR (auto_blast_last_run AT TIME ZONE 'Asia/Jakarta')::date < (NOW() AT TIME ZONE 'Asia/Jakarta')::date
            OR ((NOW() AT TIME ZONE 'Asia/Jakarta')::date = DATE '2026-10-09' AND EXTRACT(HOUR FROM NOW() AT TIME ZONE 'Asia/Jakarta') >= 16 AND (auto_blast_last_run AT TIME ZONE 'Asia/Jakarta')::date = DATE '2026-10-09' AND EXTRACT(HOUR FROM auto_blast_last_run AT TIME ZONE 'Asia/Jakarta') < 16)
          )
        RETURNING company_id`,
      [companyId],
    );
    if (!claimed.rowCount) continue;

    try {
      const result = await sendFleetOutstandingReminders({
        companyId,
        actor: "fleet-auto-reminder",
        suppressHours: 20,
        sendType: "auto",
        minOutstanding: 50_000,
      });
      await updateWorkerState(companyId, {
        success: result.failed === 0 && (result.sent + result.skippedSuppressed + result.skippedNoPhone) === result.eligible && result.skippedNoPhone === 0,
        senderDevice: result.senderDevice ?? null,
        deviceStatus: result.deviceStatus ?? null,
        result,
        error: result.failed > 0 ? `${result.failed} pesan gagal dikirim: ${result.lastError ?? "provider error"}` : result.skippedNoPhone > 0 ? `${result.skippedNoPhone} driver tidak memiliki nomor WhatsApp valid.` : null,
      });

      if (result.failed > 0) {
        await pool.query(
          `UPDATE public.fleet_settings
              SET auto_blast_last_run=NULL,updated_at=NOW()
            WHERE company_id=$1`,
          [companyId],
        ).catch(() => undefined);
      }

      output.push(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await updateWorkerState(companyId, { error: message });
      await pool.query(
        `UPDATE public.fleet_settings
            SET auto_blast_last_run=NULL,updated_at=NOW()
          WHERE company_id=$1`,
        [companyId],
      ).catch(() => undefined);
    }
  }
  return output;
}

export async function runFleetOneTimeResend() {
  const claim = await pool.query<{id:string;company_id:number;driver_ids:number[]}>(`
    UPDATE public.fleet_one_time_resend
    SET state='running',updated_at=NOW()
    WHERE id=(SELECT id FROM public.fleet_one_time_resend WHERE state='queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id,company_id,driver_ids
  `);
  const job = claim.rows[0];
  if (!job) return;
  try {
    const result = await sendFleetOutstandingReminders({
      companyId: job.company_id,
      ids: job.driver_ids,
      actor: "one-time-resend:" + job.id,
      sendType: "auto",
      minOutstanding: 50000,
      oneTimeResendId: job.id,
    });
    await pool.query(
      "UPDATE public.fleet_one_time_resend SET state='completed',result=$2::jsonb,updated_at=NOW() WHERE id=$1",
      [job.id,JSON.stringify(result)],
    );
  } catch (error) {
    await pool.query(
      "UPDATE public.fleet_one_time_resend SET state='failed',error=$2,updated_at=NOW() WHERE id=$1",
      [job.id,String(error).slice(0,500)],
    );
  }
}
