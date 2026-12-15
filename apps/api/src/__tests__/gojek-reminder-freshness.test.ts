import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../lib/fleet-wa-reminder.ts", import.meta.url), "utf8");
const gate = source.match(/const freshSync[\s\S]*?\x60(SELECT j\.id[\s\S]*?)\x60/)?.[1] ?? "";
const cases = [
  {name:"complete same-day report and H-1 transaction",expected:1,change:""},
  {name:"driver snapshot only",expected:0,change:"DELETE FROM public.fleet_transactions; DELETE FROM public.fleet_reports;"},
  {name:"old report",expected:0,change:"UPDATE public.fleet_reports SET created_at=NOW()-INTERVAL '2 days'"},
  {name:"partial report",expected:0,change:"UPDATE public.fleet_reports SET status='partial'"},
  {name:"report with errors",expected:0,change:"UPDATE public.fleet_reports SET error_count=1"},
  {name:"empty report",expected:0,change:"UPDATE public.fleet_reports SET row_count=0"},
  {name:"stale transaction",expected:0,change:"UPDATE public.fleet_transactions SET transaction_date=(NOW() AT TIME ZONE 'Asia/Jakarta')::date-2"},
  {name:"transaction from wrong company",expected:0,change:"UPDATE public.fleet_transactions SET company_id=2"},
  {name:"wrong report company",expected:0,change:"UPDATE public.fleet_reports SET company_id=2"},
  {name:"stale driver snapshot",expected:0,change:"UPDATE public.fleet_gojek_sync_jobs SET finished_at=NOW()-INTERVAL '2 days'"},
  {name:"wrong export type",expected:0,change:"UPDATE public.fleet_gojek_sync_jobs SET result=jsonb_build_object('exportType','transactions')"},
  {name:"failed snapshot",expected:0,change:"UPDATE public.fleet_gojek_sync_jobs SET status='failed'"},
  {name:"unrelated report type",expected:0,change:"UPDATE public.fleet_reports SET report_type='other'"},
];
describe("Fleet automatic reminder freshness gate on isolated PostgreSQL",()=>{
  let db:PGlite;
  beforeAll(async()=>{
    expect(gate).not.toBe("");
    db=new PGlite();
    await db.exec(`
      CREATE TABLE public.fleet_gojek_sync_jobs(id bigint PRIMARY KEY,company_id integer,status text,result jsonb,finished_at timestamptz);
      CREATE TABLE public.fleet_reports(id bigint PRIMARY KEY,company_id integer,report_type text,status text,error_count integer,row_count integer,created_at timestamptz);
      CREATE TABLE public.fleet_transactions(report_id bigint,company_id integer,transaction_date date);
    `);
  },30000);
  afterAll(async()=>{if(db) await db.close();});
  for(const c of cases){
    it(c.name,async()=>{
      await db.exec(`
        TRUNCATE public.fleet_gojek_sync_jobs,public.fleet_reports,public.fleet_transactions;
        INSERT INTO public.fleet_gojek_sync_jobs VALUES(1,1,'succeeded',jsonb_build_object('exportType','driver_snapshot'),NOW());
        INSERT INTO public.fleet_reports VALUES(1,1,'gojek_driver','done',0,1,NOW());
        INSERT INTO public.fleet_transactions VALUES(1,1,(NOW() AT TIME ZONE 'Asia/Jakarta')::date-1);
      `);
      if(c.change) await db.exec(c.change);
      const result=await db.query(gate,[1]);
      expect(result.rows).toHaveLength(c.expected);
    });
  }
});
describe("Fleet DEV candidate pin",()=>{
  it("validates and deploys the same SHA without resetting main",()=>{
    const workflow=readFileSync(new URL("../../../../.github/workflows/deploy-dev.yml",import.meta.url),"utf8");
    expect(workflow).toContain('test "$EXPECTED_SHA" = "$CANDIDATE_SHA"');
    expect(workflow).toContain('ref: ${{ github.sha }}');
    expect(workflow).toContain('test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA"');
    expect(workflow).toContain('environment: fleet-dev');
    expect(workflow).toContain('test "$DEPLOY_PATH" = "/opt/fleet-intelligence-dev"');
    expect(workflow).not.toContain('git reset --hard origin/main');
    expect(workflow).toContain('npm run test');
  });
});
