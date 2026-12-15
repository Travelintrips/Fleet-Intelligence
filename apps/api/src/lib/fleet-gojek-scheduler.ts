import { pool } from "./db";

/**
 * Enqueue after 01:00 WIB per Jakarta date (up to three attempts, 30-minute failed-job cooldown), for companies that opted into
 * automatic Fleet reminders. The database advisory lock prevents duplicate jobs
 * across multiple API instances/restarts.
 */
export async function runFleetGojekScheduledSyncSweep(): Promise<number[]> {
  if (process.env.APP_ENV === "development" || process.env.NODE_ENV !== "production") return [];
  const hour = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta", hour: "2-digit", hourCycle: "h23"
  }).format(new Date()));
  if (hour < 1) return [];
  const day = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const actor = `fleet-scheduler-0100-wib:${day}`;
  const client = await pool.connect();
  const queued: number[] = [];
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('fleet_gojek_daily_sync'))");
    const companies = await client.query<{company_id:number}>(`
      SELECT company_id FROM public.fleet_settings
      WHERE auto_blast_enabled=true
    `);
    for (const row of companies.rows) {
      const companyId = Number(row.company_id);
      const result = await client.query<{id:string}>(`
        INSERT INTO public.fleet_gojek_sync_jobs(company_id,requested_by,status)
        SELECT $1,$2,'pending'
        WHERE NOT EXISTS (
          SELECT 1 FROM public.fleet_gojek_sync_jobs
          WHERE company_id=$1 AND requested_by=$2
            AND (status IS DISTINCT FROM 'failed' OR finished_at IS NULL
              OR finished_at > NOW() - INTERVAL '30 minutes')
        ) AND (
          SELECT COUNT(*) FROM public.fleet_gojek_sync_jobs
          WHERE company_id=$1 AND requested_by=$2
        ) < 3 AND NOT EXISTS(
          SELECT 1 FROM public.fleet_gojek_sync_jobs
          WHERE company_id=$1 AND status IN ('pending','running')
        )
        RETURNING id
      `, [companyId, actor]);
      if (result.rowCount) queued.push(companyId);
    }
    // Transactions are an independent job: a failed transaction export must not
    // interrupt the existing driver/outstanding snapshot or WhatsApp schedules.
    for (const row of companies.rows) {
      const companyId = Number(row.company_id);
      const txActor = `fleet-scheduler-transactions-0100-wib:${day}`;
      await client.query(`
        INSERT INTO public.fleet_gojek_sync_jobs(company_id,requested_by,status)
        SELECT $1,$2,'pending'
        WHERE EXISTS (
          SELECT 1 FROM public.fleet_gojek_sync_jobs
          WHERE company_id=$1 AND requested_by=$3 AND status='succeeded'
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.fleet_gojek_sync_jobs
          WHERE company_id=$1 AND requested_by=$2
            AND (status IS DISTINCT FROM 'failed' OR finished_at IS NULL
              OR finished_at > NOW() - INTERVAL '30 minutes')
        ) AND (
          SELECT COUNT(*) FROM public.fleet_gojek_sync_jobs
          WHERE company_id=$1 AND requested_by=$2
        ) < 3
        AND NOT EXISTS (
          SELECT 1 FROM public.fleet_gojek_sync_jobs
          WHERE company_id=$1 AND status IN ('pending','running')
        )
      `,[companyId,txActor,actor]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return queued;
}
