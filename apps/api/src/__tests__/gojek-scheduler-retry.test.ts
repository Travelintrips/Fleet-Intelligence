import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../lib/fleet-gojek-scheduler.ts", import.meta.url), "utf8");
const inserts = [...source.matchAll(/\x60(\s*INSERT INTO public\.fleet_gojek_sync_jobs[\s\S]*?)\x60/g)].map(m => m[1]);
const driverActor = "fleet-scheduler-0100-wib:2026-12-15";
const txActor = "fleet-scheduler-transactions-0100-wib:2026-12-15";
const old = "2000-01-01T00:00:00Z";
const recent = "2999-01-01T00:00:00Z";
type Row = [number, string, string, string | null];
type Case = { name: string; kind: 0 | 1; seed: Row[]; expected: number };
const done: Row = [1, driverActor, "succeeded", old];
const cases: Case[] = [
  {name:"initial driver", kind:0, seed:[], expected:1},
  {name:"retry old driver failure",kind:0,seed:[[1,driverActor,"failed",old]],expected:1},
  {name:"driver cooldown",kind:0,seed:[[1,driverActor,"failed",recent]],expected:0},
  {name:"driver maximum 3 attempts",kind:0,seed:Array.from({length:3},():Row=>[1,driverActor,"failed",old]),expected:0},
  {name:"driver already succeeded",kind:0,seed:[done],expected:0},
  {name:"running manual job blocks",kind:0,seed:[[1,"manual","running",null]],expected:0},
  {name:"other company does not block",kind:0,seed:[[2,driverActor,"running",null]],expected:1},
  {name:"transaction waits for driver",kind:1,seed:[],expected:0},
  {name:"initial transaction after driver",kind:1,seed:[done],expected:1},
  {name:"retry old transaction failure",kind:1,seed:[done,[1,txActor,"failed",old]],expected:1},
  {name:"transaction cooldown",kind:1,seed:[done,[1,txActor,"failed",recent]],expected:0},
  {name:"transaction maximum 3 attempts",kind:1,seed:[done,...Array.from({length:3},():Row=>[1,txActor,"failed",old])],expected:0},
  {name:"transaction already succeeded",kind:1,seed:[done,[1,txActor,"succeeded",old]],expected:0},
  {name:"pending manual job blocks",kind:1,seed:[done,[1,"manual","pending",null]],expected:0},
  {name:"other company driver cannot unlock",kind:1,seed:[[2,driverActor,"succeeded",old]],expected:0},
  {name:"failed without finish timestamp blocks",kind:0,seed:[[1,driverActor,"failed",null]],expected:0},
];

describe("scheduled Gojek retry SQL on isolated PostgreSQL", () => {
  let db: PGlite;
  beforeAll(async () => {
    expect(inserts).toHaveLength(2);
    db = new PGlite();
    await db.exec("CREATE TABLE public.fleet_gojek_sync_jobs(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, company_id integer NOT NULL, requested_by text NOT NULL, status text NOT NULL, finished_at timestamptz)");
  }, 30000);
  afterAll(async () => { if (db) await db.close(); });
  for (const scenario of cases) {
    it(scenario.name, async () => {
      await db.exec("TRUNCATE public.fleet_gojek_sync_jobs");
      for (const row of scenario.seed) {
        await db.query("INSERT INTO public.fleet_gojek_sync_jobs(company_id,requested_by,status,finished_at) VALUES($1,$2,$3,$4)",row);
      }
      const params = scenario.kind === 0 ? [1,driverActor] : [1,txActor,driverActor];
      await db.query(inserts[scenario.kind],params);
      const result = await db.query<{n:number}>("SELECT COUNT(*)::integer AS n FROM public.fleet_gojek_sync_jobs");
      expect(result.rows[0].n).toBe(scenario.seed.length + scenario.expected);
      // Repeat immediately: pending and running exclusions prevent duplicate work.
      await db.query(inserts[scenario.kind],params);
      const repeated = await db.query<{n:number}>("SELECT COUNT(*)::integer AS n FROM public.fleet_gojek_sync_jobs");
      expect(repeated.rows[0].n).toBe(scenario.seed.length + scenario.expected);
    });
  }
});
