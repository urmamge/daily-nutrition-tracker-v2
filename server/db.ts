import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { DayLog, Entry, Food, HistoryResult, Nutrients } from "../shared/types.ts";
import { nutrientsFromPer100 } from "../shared/types.ts";

// v2 keeps its own data folder so it never touches the original app's database.
export const APP_DIR = process.env.NUTRITION_DATA_DIR ?? join(homedir(), ".calorie_tracker_v2");
mkdirSync(APP_DIR, { recursive: true });

const db = new DatabaseSync(join(APP_DIR, "calories.db"));

// Same schema as the original Python app, so its database can be imported as-is.
db.exec(`CREATE TABLE IF NOT EXISTS foods (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL, brand TEXT DEFAULT '',
    calories REAL NOT NULL DEFAULT 0, protein REAL NOT NULL DEFAULT 0,
    carbs REAL NOT NULL DEFAULT 0, fat REAL NOT NULL DEFAULT 0,
    source TEXT DEFAULT 'Custom'
)`);
db.exec(`CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL, food_id INTEGER,
    food_name TEXT NOT NULL, grams REAL NOT NULL,
    calories REAL NOT NULL, protein REAL NOT NULL,
    carbs REAL NOT NULL, fat REAL NOT NULL, sync_id TEXT,
    FOREIGN KEY(food_id) REFERENCES foods(id)
)`);
const entryColumns = db.prepare("PRAGMA table_info(entries)").all().map((r) => r.name);
if (!entryColumns.includes("sync_id")) db.exec("ALTER TABLE entries ADD COLUMN sync_id TEXT");
for (const row of db.prepare("SELECT id FROM entries WHERE sync_id IS NULL").all()) {
  db.prepare("UPDATE entries SET sync_id=? WHERE id=?").run(randomUUID(), row.id as number);
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS entries_sync_id ON entries(sync_id)");
db.exec("CREATE TABLE IF NOT EXISTS pending_sync_deletions (sync_id TEXT PRIMARY KEY)");
db.exec(`CREATE TABLE IF NOT EXISTS custom_foods (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL COLLATE NOCASE,
    brand TEXT NOT NULL DEFAULT '' COLLATE NOCASE,
    calories REAL NOT NULL DEFAULT 0,
    protein REAL NOT NULL DEFAULT 0,
    carbs REAL NOT NULL DEFAULT 0,
    fat REAL NOT NULL DEFAULT 0,
    UNIQUE(name, brand)
)`);

// Two-way website sync: `synced` marks rows known to exist in Supabase, so a row that later disappears from Supabase
// was deleted on the website (and is removed here), while unsynced rows are new local ones still to be uploaded.
for (const table of ["entries", "custom_foods"]) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
  if (!cols.includes("synced")) db.exec(`ALTER TABLE ${table} ADD COLUMN synced INTEGER NOT NULL DEFAULT 0`);
}
// Saved foods are matched across devices by name + brand (case-insensitive), see foodKey().
db.exec("CREATE TABLE IF NOT EXISTS pending_food_deletions (food_key TEXT PRIMARY KEY)");

const DAY_MS = 86_400_000;

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function daysBetween(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS);
}

export function getDay(date: string): DayLog {
  const entries = db
    .prepare("SELECT id,date,food_name,grams,calories,protein,carbs,fat FROM entries WHERE date=? ORDER BY id DESC")
    .all(date) as unknown as Entry[];
  const totals: Nutrients = { calories: 0, protein: 0, carbs: 0, fat: 0 };
  for (const e of entries) {
    totals.calories += e.calories;
    totals.protein += e.protein;
    totals.carbs += e.carbs;
    totals.fat += e.fat;
  }
  return { date, entries, totals };
}

export function addEntry(food: Food, grams: number, date: string): void {
  const vals = nutrientsFromPer100(food, grams);
  db.exec("BEGIN");
  try {
    const { lastInsertRowid } = db
      .prepare("INSERT INTO foods(name,brand,calories,protein,carbs,fat,source) VALUES(?,?,?,?,?,?,?)")
      .run(food.name, food.brand ?? "", food.calories, food.protein, food.carbs, food.fat, food.source ?? "Open Food Facts");
    db.prepare(
      `INSERT INTO entries(date,food_id,food_name,grams,calories,protein,carbs,fat,sync_id)
       VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(date, lastInsertRowid, food.name, grams, vals.calories, vals.protein, vals.carbs, vals.fat, randomUUID());
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function removeEntry(id: number): boolean {
  const row = db.prepare("SELECT sync_id FROM entries WHERE id=?").get(id);
  if (!row) return false;
  if (row.sync_id) db.prepare("INSERT OR IGNORE INTO pending_sync_deletions(sync_id) VALUES(?)").run(row.sync_id as string);
  db.prepare("DELETE FROM entries WHERE id=?").run(id);
  return true;
}

export function listCustomFoods(): Food[] {
  return db
    .prepare(
      `SELECT id, name, brand, calories, protein, carbs, fat FROM custom_foods
       ORDER BY name COLLATE NOCASE, brand COLLATE NOCASE`,
    )
    .all()
    .map((r) => ({ ...(r as unknown as Food), source: "Custom" as const }));
}

/** Returns false when a food with the same name and brand is already saved. */
export function saveCustomFood(food: Food): boolean {
  const { changes } = db
    .prepare(
      `INSERT OR IGNORE INTO custom_foods (name, brand, calories, protein, carbs, fat)
       VALUES(?,?,?,?,?,?)`,
    )
    .run(food.name, food.brand ?? "", food.calories, food.protein, food.carbs, food.fat);
  return Number(changes) > 0;
}

export function removeCustomFood(id: number): boolean {
  const row = db.prepare("SELECT name, brand, synced FROM custom_foods WHERE id=?").get(id);
  if (!row) return false;
  if (row.synced) db.prepare("INSERT OR IGNORE INTO pending_food_deletions(food_key) VALUES(?)").run(foodKey(row as any));
  db.prepare("DELETE FROM custom_foods WHERE id=?").run(id);
  return true;
}

export function getHistory(weeks: number, end: string): HistoryResult {
  let start = addDays(end, -(weeks * 7 - 1));
  const first = db.prepare("SELECT MIN(date) AS d FROM entries").get()?.d as string | null;
  if (first && first > start) start = first;
  const activeDays = Math.max(0, daysBetween(start, end) + 1);

  const rows = db
    .prepare(
      `SELECT date, SUM(calories) calories, SUM(protein) protein, SUM(carbs) carbs,
       SUM(fat) fat, COUNT(*) entries FROM entries
       WHERE date BETWEEN ? AND ? GROUP BY date`,
    )
    .all(start, end);
  const byDate = new Map(rows.map((r) => [r.date as string, r]));

  const sums: Nutrients = { calories: 0, protein: 0, carbs: 0, fat: 0 };
  const days = [];
  for (let offset = 0; offset < activeDays; offset++) {
    const date = addDays(end, -offset);
    const r = byDate.get(date);
    const day = {
      date,
      calories: Number(r?.calories ?? 0),
      protein: Number(r?.protein ?? 0),
      carbs: Number(r?.carbs ?? 0),
      fat: Number(r?.fat ?? 0),
      entries: Number(r?.entries ?? 0),
    };
    sums.calories += day.calories;
    sums.protein += day.protein;
    sums.carbs += day.carbs;
    sums.fat += day.fat;
    days.push(day);
  }

  return {
    start: activeDays ? start : null,
    end,
    activeDays,
    averages: activeDays
      ? {
          calories: sums.calories / activeDays,
          protein: sums.protein / activeDays,
          carbs: sums.carbs / activeDays,
          fat: sums.fat / activeDays,
        }
      : null,
    days,
  };
}

function csvCell(value: unknown): string {
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Excel runs a cell that starts with one of these as a formula, and anyone can edit names on Open Food Facts.
function csvText(value: unknown): string {
  const s = String(value);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

export function exportCsv(): string {
  const rows = db
    .prepare("SELECT date,food_name,grams,calories,protein,carbs,fat FROM entries ORDER BY date,id")
    .all();
  const lines = [["Date", "Food", "Weight (g)", "Calories (kcal)", "Protein (g)", "Carbs (g)", "Fat (g)"]];
  for (const r of rows) lines.push([r.date, csvText(r.food_name), r.grams, r.calories, r.protein, r.carbs, r.fat].map(String));
  // BOM so Excel opens it as UTF-8, matching the original export.
  return "﻿" + lines.map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export interface SyncEntry extends Nutrients {
  sync_id: string;
  date: string;
  food_name: string;
  grams: number;
}

export interface SyncFood extends Nutrients {
  name: string;
  brand: string;
}

export function foodKey(f: { name: string; brand?: string | null }): string {
  return `${f.name.trim().toLowerCase()}|${(f.brand ?? "").trim().toLowerCase()}`;
}

function transaction<T>(fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// ---- Entries ----

export function pendingEntryDeletions(): string[] {
  return db.prepare("SELECT sync_id FROM pending_sync_deletions").all().map((r) => r.sync_id as string);
}

export function clearPendingDeletions(syncIds: string[]): void {
  const stmt = db.prepare("DELETE FROM pending_sync_deletions WHERE sync_id=?");
  for (const id of syncIds) stmt.run(id);
}

/** Local entries not yet uploaded. */
export function unsyncedEntries(): SyncEntry[] {
  return db
    .prepare("SELECT sync_id,date,food_name,grams,calories,protein,carbs,fat FROM entries WHERE synced=0")
    .all()
    .map((r) => ({ ...r }) as unknown as SyncEntry);
}

export function markEntriesSynced(syncIds: string[]): void {
  const stmt = db.prepare("UPDATE entries SET synced=1 WHERE sync_id=?");
  transaction(() => syncIds.forEach((id) => stmt.run(id)));
}

/**
 * Applies the full list of the account's Supabase entries: adds entries logged elsewhere and removes synced entries
 * that were deleted elsewhere. Returns the number of local rows changed.
 */
export function mergeRemoteEntries(remote: SyncEntry[]): number {
  return transaction(() => {
    const remoteIds = new Set(remote.map((r) => r.sync_id));
    const pending = new Set(pendingEntryDeletions());
    const local = new Map(
      db.prepare("SELECT sync_id, synced FROM entries").all().map((r) => [r.sync_id as string, Number(r.synced)]),
    );
    let changes = 0;
    const insert = db.prepare(
      `INSERT INTO entries(date,food_id,food_name,grams,calories,protein,carbs,fat,sync_id,synced)
       VALUES(?,NULL,?,?,?,?,?,?,?,1)`,
    );
    for (const r of remote) {
      if (local.has(r.sync_id)) {
        if (!local.get(r.sync_id)) db.prepare("UPDATE entries SET synced=1 WHERE sync_id=?").run(r.sync_id);
        continue;
      }
      if (pending.has(r.sync_id)) continue;
      insert.run(r.date, r.food_name, r.grams, r.calories, r.protein, r.carbs, r.fat, r.sync_id);
      changes++;
    }
    const del = db.prepare("DELETE FROM entries WHERE sync_id=?");
    for (const [syncId, synced] of local) {
      if (synced && !remoteIds.has(syncId)) {
        del.run(syncId);
        changes++;
      }
    }
    return changes;
  });
}

// ---- Saved custom foods ----

export function pendingFoodDeletions(): string[] {
  return db.prepare("SELECT food_key FROM pending_food_deletions").all().map((r) => r.food_key as string);
}

export function clearPendingFoodDeletions(keys: string[]): void {
  const stmt = db.prepare("DELETE FROM pending_food_deletions WHERE food_key=?");
  for (const k of keys) stmt.run(k);
}

export function unsyncedFoods(): SyncFood[] {
  return db
    .prepare("SELECT name, brand, calories, protein, carbs, fat FROM custom_foods WHERE synced=0")
    .all()
    .map((r) => ({ ...r }) as unknown as SyncFood);
}

export function markFoodsSynced(keys: string[]): void {
  const wanted = new Set(keys);
  const rows = db.prepare("SELECT id, name, brand FROM custom_foods WHERE synced=0").all();
  const stmt = db.prepare("UPDATE custom_foods SET synced=1 WHERE id=?");
  transaction(() => rows.forEach((r) => wanted.has(foodKey(r as any)) && stmt.run(r.id as number)));
}

/** Same as mergeRemoteEntries, for saved foods matched by name + brand. Returns the number of local rows changed. */
export function mergeRemoteFoods(remote: SyncFood[]): number {
  return transaction(() => {
    const remoteKeys = new Set(remote.map(foodKey));
    const pending = new Set(pendingFoodDeletions());
    const local = new Map(
      db.prepare("SELECT id, name, brand, synced FROM custom_foods").all().map((r) => [foodKey(r as any), r]),
    );
    let changes = 0;
    const insert = db.prepare(
      "INSERT OR IGNORE INTO custom_foods(name,brand,calories,protein,carbs,fat,synced) VALUES(?,?,?,?,?,?,1)",
    );
    for (const r of remote) {
      const key = foodKey(r);
      const row = local.get(key);
      if (row) {
        if (!row.synced) db.prepare("UPDATE custom_foods SET synced=1 WHERE id=?").run(row.id as number);
        continue;
      }
      if (pending.has(key)) continue;
      changes += Number(insert.run(r.name, r.brand ?? "", r.calories, r.protein, r.carbs, r.fat).changes);
      local.set(key, { synced: 1 } as any);
    }
    const del = db.prepare("DELETE FROM custom_foods WHERE id=?");
    for (const [key, row] of local) {
      if (row.synced && row.id != null && !remoteKeys.has(key)) {
        del.run(row.id as number);
        changes++;
      }
    }
    return changes;
  });
}
