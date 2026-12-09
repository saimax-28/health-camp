import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  calculateEdgeMeters,
  type Department,
  type MapEdge,
  type MapNode,
  type SpeechLang,
  type Station,
  type Token,
  type TokenStatus,
} from '../lib/campEngine';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface UserRecord {
  id: string;
  username: string;
  passwordHash: string;
  role: 'host' | 'doctor';
  displayName: string;
  stationId: string | null;
  department: Department | null;
  approvalStatus: ApprovalStatus;
  createdAt: string;
}

export interface DoctorAccountSummary {
  id: string;
  username: string;
  role: 'doctor';
  displayName: string;
  stationId: string | null;
  department: Department;
  approvalStatus: ApprovalStatus;
  createdAt: string;
}

export interface GsmLogRecord {
  id: string;
  tokenId: string | null;
  tokenNumber: string;
  phone: string;
  rings: number;
  channel: string;
  lang: SpeechLang;
  message: string;
  createdAt: string;
}

export interface AuthSession {
  tokenHash: string;
  userId: string;
  username: string;
  role: 'host' | 'doctor';
  displayName: string;
  stationId: string | null;
  department: Department | null;
  expiresAt: string;
}

export function hashPassword(password: string, existingSalt?: string): string {
  const salt = existingSalt ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (derivedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, expectedBuf);
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export class CampDatabase {
  public db: DatabaseSync;

  constructor(dbPath = path.resolve(process.cwd(), 'campqueue.db')) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
    this.seedIfEmpty();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('host', 'doctor')),
        display_name TEXT NOT NULL,
        station_id TEXT,
        department TEXT CHECK (department IN ('vitals', 'lab', 'eye', 'general', 'pharmacy') OR department IS NULL),
        approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
        created_at TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('host', 'doctor')),
        station_id TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS map_nodes (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        node_type TEXT NOT NULL CHECK (node_type IN ('entry', 'checkpoint', 'booth')),
        x REAL NOT NULL,
        y REAL NOT NULL,
        floor_zone_color TEXT NOT NULL,
        floor_zone_shape TEXT NOT NULL,
        landmark_cue TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS map_edges (
        id TEXT PRIMARY KEY,
        from_node_id TEXT NOT NULL,
        to_node_id TEXT NOT NULL,
        distance_meters INTEGER NOT NULL,
        corridor_name TEXT NOT NULL,
        blocked INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (from_node_id) REFERENCES map_nodes(id) ON DELETE CASCADE,
        FOREIGN KEY (to_node_id) REFERENCES map_nodes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS stations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        department TEXT NOT NULL CHECK (department IN ('vitals', 'lab', 'eye', 'general', 'pharmacy')),
        node_id TEXT NOT NULL,
        avg_service_sec INTEGER NOT NULL,
        is_open INTEGER NOT NULL DEFAULT 1,
        doctor_name TEXT NOT NULL,
        FOREIGN KEY (node_id) REFERENCES map_nodes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tokens (
        id TEXT PRIMARY KEY,
        token_number TEXT UNIQUE NOT NULL,
        patient_name TEXT NOT NULL,
        age INTEGER,
        phone TEXT,
        preferred_lang TEXT NOT NULL CHECK (preferred_lang IN ('hi-IN', 'kn-IN', 'en-IN')),
        buddy_group_id TEXT,
        required_stations_json TEXT NOT NULL,
        completed_stations_json TEXT NOT NULL,
        current_department TEXT,
        assigned_station_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'paging', 'in_service', 'completed')),
        last_checkpoint_node_id TEXT NOT NULL,
        started_at TEXT,
        auto_notified_next INTEGER NOT NULL DEFAULT 0,
        next_alert_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (assigned_station_id) REFERENCES stations(id) ON DELETE SET NULL,
        FOREIGN KEY (last_checkpoint_node_id) REFERENCES map_nodes(id)
      );

      CREATE TABLE IF NOT EXISTS gsm_logs (
        id TEXT PRIMARY KEY,
        token_id TEXT,
        token_number TEXT NOT NULL,
        phone TEXT NOT NULL,
        rings INTEGER NOT NULL,
        channel TEXT NOT NULL,
        lang TEXT NOT NULL CHECK (lang IN ('hi-IN', 'kn-IN', 'en-IN')),
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (token_id) REFERENCES tokens(id) ON DELETE SET NULL
      );
    `);

    const tokensMeta = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tokens'")
      .get() as { sql?: string } | undefined;
    if (tokensMeta?.sql && !tokensMeta.sql.includes("'en-IN'")) {
      this.db.exec('PRAGMA foreign_keys = OFF;');
      this.db.exec(`
        BEGIN;
        CREATE TABLE tokens_migrated (
          id TEXT PRIMARY KEY,
          token_number TEXT UNIQUE NOT NULL,
          patient_name TEXT NOT NULL,
          age INTEGER,
          phone TEXT,
          preferred_lang TEXT NOT NULL CHECK (preferred_lang IN ('hi-IN', 'kn-IN', 'en-IN')),
          buddy_group_id TEXT,
          required_stations_json TEXT NOT NULL,
          completed_stations_json TEXT NOT NULL,
          current_department TEXT,
          assigned_station_id TEXT,
          status TEXT NOT NULL CHECK (status IN ('waiting', 'paging', 'in_service', 'completed')),
          last_checkpoint_node_id TEXT NOT NULL,
          started_at TEXT,
          auto_notified_next INTEGER NOT NULL DEFAULT 0,
          next_alert_seq INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (assigned_station_id) REFERENCES stations(id) ON DELETE SET NULL,
          FOREIGN KEY (last_checkpoint_node_id) REFERENCES map_nodes(id)
        );
        INSERT INTO tokens_migrated SELECT
          id, token_number, patient_name, age, phone, preferred_lang, buddy_group_id,
          required_stations_json, completed_stations_json, current_department, assigned_station_id,
          status, last_checkpoint_node_id, NULL, auto_notified_next, next_alert_seq, created_at, updated_at
        FROM tokens;
        DROP TABLE tokens;
        ALTER TABLE tokens_migrated RENAME TO tokens;
        COMMIT;
      `);
      this.db.exec('PRAGMA foreign_keys = ON;');
    }

    const logsMeta = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gsm_logs'")
      .get() as { sql?: string } | undefined;
    if (logsMeta?.sql && !logsMeta.sql.includes("'en-IN'")) {
      this.db.exec('PRAGMA foreign_keys = OFF;');
      this.db.exec(`
        BEGIN;
        CREATE TABLE gsm_logs_migrated (
          id TEXT PRIMARY KEY,
          token_id TEXT,
          token_number TEXT NOT NULL,
          phone TEXT NOT NULL,
          rings INTEGER NOT NULL,
          channel TEXT NOT NULL,
          lang TEXT NOT NULL CHECK (lang IN ('hi-IN', 'kn-IN', 'en-IN')),
          message TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY (token_id) REFERENCES tokens(id) ON DELETE SET NULL
        );
        INSERT INTO gsm_logs_migrated SELECT * FROM gsm_logs;
        DROP TABLE gsm_logs;
        ALTER TABLE gsm_logs_migrated RENAME TO gsm_logs;
        COMMIT;
      `);
      this.db.exec('PRAGMA foreign_keys = ON;');
    }

    const userCols = this.db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
    const colSet = new Set(userCols.map((c) => c.name));
    if (!colSet.has('department')) {
      this.db.exec(
        "ALTER TABLE users ADD COLUMN department TEXT CHECK (department IN ('vitals', 'lab', 'eye', 'general', 'pharmacy') OR department IS NULL);"
      );
    }
    if (!colSet.has('approval_status')) {
      this.db.exec(
        "ALTER TABLE users ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending', 'approved', 'rejected'));"
      );
    }
    if (!colSet.has('created_at')) {
      this.db.exec("ALTER TABLE users ADD COLUMN created_at TEXT NOT NULL DEFAULT '';");
    }
    // Backfill department for any pre-existing doctor rows missing department
    this.db.exec(`
      UPDATE users
      SET department = (SELECT s.department FROM stations s WHERE s.id = users.station_id)
      WHERE role = 'doctor' AND department IS NULL AND station_id IS NOT NULL;
    `);
    this.db
      .prepare("UPDATE users SET created_at = ? WHERE created_at = ''")
      .run(new Date().toISOString());

    const tokenCols = this.db.prepare('PRAGMA table_info(tokens)').all() as Array<{ name: string }>;
    const tokenColSet = new Set(tokenCols.map((c) => c.name));
    if (!tokenColSet.has('started_at')) {
      this.db.exec('ALTER TABLE tokens ADD COLUMN started_at TEXT;');
    }
    this.db.exec(
      "UPDATE tokens SET started_at = updated_at WHERE status = 'in_service' AND started_at IS NULL;"
    );
  }

  private seedIfEmpty(): void {
    const existingNodes = this.db.prepare('SELECT COUNT(*) AS cnt FROM map_nodes').get() as { cnt: number };
    if (existingNodes.cnt > 0) return;

    const nodes: MapNode[] = [
      { id: 'entry', label: 'Camp Entry & Registration', nodeType: 'entry', x: 85, y: 255, floorZoneColor: '#0D9488', floorZoneShape: 'Circle', landmarkCue: 'Main Archway & Help Desk' },
      { id: 'cp_central', label: 'Central Canopy Junction', nodeType: 'checkpoint', x: 295, y: 255, floorZoneColor: '#0284C7', floorZoneShape: 'Square', landmarkCue: 'Drinking Water & Shade Canopy' },
      { id: 'cp_east', label: 'East Corridor Junction', nodeType: 'checkpoint', x: 585, y: 255, floorZoneColor: '#0284C7', floorZoneShape: 'Diamond', landmarkCue: 'Waiting Benches & PA Speaker' },
      { id: 'n_vit_1', label: 'Vitals Booth 1', nodeType: 'booth', x: 225, y: 100, floorZoneColor: '#16A34A', floorZoneShape: 'Triangle', landmarkCue: 'Follow Green Triangle Tape (North-West)' },
      { id: 'n_vit_2', label: 'Vitals Booth 2', nodeType: 'booth', x: 425, y: 100, floorZoneColor: '#16A34A', floorZoneShape: 'Hexagon', landmarkCue: 'Follow Green Hexagon Tape (North)' },
      { id: 'n_lab_1', label: 'Blood & Diagnostic Lab', nodeType: 'booth', x: 295, y: 410, floorZoneColor: '#D97706', floorZoneShape: 'Square', landmarkCue: 'Follow Amber Square Tape (South Tent)' },
      { id: 'n_eye_1', label: 'Eye & Vision Booth', nodeType: 'booth', x: 585, y: 100, floorZoneColor: '#2563EB', floorZoneShape: 'Circle', landmarkCue: 'Follow Blue Circle Tape (North-East)' },
      { id: 'n_gen_1', label: 'General Medicine Booth 1', nodeType: 'booth', x: 585, y: 410, floorZoneColor: '#0D9488', floorZoneShape: 'Star', landmarkCue: 'Follow Teal Star Tape (South-East)' },
      { id: 'n_gen_2', label: 'General Medicine Booth 2', nodeType: 'booth', x: 805, y: 390, floorZoneColor: '#0D9488', floorZoneShape: 'Diamond', landmarkCue: 'Follow Teal Diamond Tape (Far East)' },
      { id: 'n_pharm_1', label: 'Pharmacy Counter', nodeType: 'booth', x: 805, y: 120, floorZoneColor: '#DB2777', floorZoneShape: 'Circle', landmarkCue: 'Follow Coral Circle Tape near Exit' },
    ];

    const insertNode = this.db.prepare(`
      INSERT INTO map_nodes (id, label, node_type, x, y, floor_zone_color, floor_zone_shape, landmark_cue)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const n of nodes) {
      insertNode.run(n.id, n.label, n.nodeType, n.x, n.y, n.floorZoneColor, n.floorZoneShape, n.landmarkCue);
    }

    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const edgeSpecs: Array<[string, string, string, string]> = [
      ['e_entry_cp', 'entry', 'cp_central', 'Main Spine'],
      ['e_cp_vit1', 'cp_central', 'n_vit_1', 'North-West Vitals Wing'],
      ['e_cp_vit2', 'cp_central', 'n_vit_2', 'North Vitals Wing'],
      ['e_vit_cross', 'n_vit_1', 'n_vit_2', 'Vitals Crosswalk'],
      ['e_cp_lab', 'cp_central', 'n_lab_1', 'South Lab Corridor'],
      ['e_cp_east', 'cp_central', 'cp_east', 'Central Spine'],
      ['e_east_eye', 'cp_east', 'n_eye_1', 'East Vision Corridor'],
      ['e_east_gen1', 'cp_east', 'n_gen_1', 'East Consult Corridor'],
      ['e_east_gen2', 'cp_east', 'n_gen_2', 'Far-East Consult Wing'],
      ['e_gen_cross', 'n_gen_1', 'n_gen_2', 'Consult Crosswalk'],
      ['e_east_pharm', 'cp_east', 'n_pharm_1', 'Pharmacy Exit Wing'],
    ];

    const insertEdge = this.db.prepare(`
      INSERT INTO map_edges (id, from_node_id, to_node_id, distance_meters, corridor_name, blocked)
      VALUES (?, ?, ?, ?, ?, 0)
    `);
    for (const [id, fromId, toId, corridorName] of edgeSpecs) {
      const dist = calculateEdgeMeters(nodeById.get(fromId)!, nodeById.get(toId)!);
      insertEdge.run(id, fromId, toId, dist, corridorName);
    }

    const stations: Station[] = [
      { id: 'st_vitals_1', name: 'Vitals Booth 1', department: 'vitals', nodeId: 'n_vit_1', avgServiceSec: 240, isOpen: true, doctorName: 'Dr. Kavita Rao' },
      { id: 'st_vitals_2', name: 'Vitals Booth 2', department: 'vitals', nodeId: 'n_vit_2', avgServiceSec: 240, isOpen: true, doctorName: 'Nurse Sunita Patil' },
      { id: 'st_lab_1', name: 'Blood & Diagnostic Lab', department: 'lab', nodeId: 'n_lab_1', avgServiceSec: 360, isOpen: true, doctorName: 'Dr. Meera Deshmukh' },
      { id: 'st_eye_1', name: 'Eye & Vision Booth', department: 'eye', nodeId: 'n_eye_1', avgServiceSec: 300, isOpen: true, doctorName: 'Dr. Raghavendra Joshi' },
      { id: 'st_gen_1', name: 'General Medicine Booth 1', department: 'general', nodeId: 'n_gen_1', avgServiceSec: 360, isOpen: true, doctorName: 'Dr. Anand Kulkarni' },
      { id: 'st_gen_2', name: 'General Medicine Booth 2', department: 'general', nodeId: 'n_gen_2', avgServiceSec: 360, isOpen: true, doctorName: 'Dr. Farhan Ahmed' },
      { id: 'st_pharm_1', name: 'Pharmacy Counter', department: 'pharmacy', nodeId: 'n_pharm_1', avgServiceSec: 180, isOpen: true, doctorName: 'Pharmacist Ramesh Gowda' },
    ];

    const insertStation = this.db.prepare(`
      INSERT INTO stations (id, name, department, node_id, avg_service_sec, is_open, doctor_name)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const s of stations) {
      insertStation.run(s.id, s.name, s.department, s.nodeId, s.avgServiceSec, s.isOpen ? 1 : 0, s.doctorName);
    }

    const seedUsers: Array<{
      id: string;
      username: string;
      password: string;
      role: 'host' | 'doctor';
      displayName: string;
      stationId: string | null;
      department: Department | null;
    }> = [
      { id: 'u_host', username: 'host', password: process.env.HOST_INITIAL_PASSWORD || 'camp123', role: 'host', displayName: 'Priya Nair (Camp Organizer)', stationId: null, department: null },
      { id: 'u_dr_vitals', username: 'dr_vitals', password: process.env.DOCTOR_INITIAL_PASSWORD || 'doc123', role: 'doctor', displayName: 'Dr. Kavita Rao', stationId: 'st_vitals_1', department: 'vitals' },
      { id: 'u_dr_eye', username: 'dr_eye', password: process.env.DOCTOR_INITIAL_PASSWORD || 'doc123', role: 'doctor', displayName: 'Dr. Raghavendra Joshi', stationId: 'st_eye_1', department: 'eye' },
      { id: 'u_dr_gen', username: 'dr_gen', password: process.env.DOCTOR_INITIAL_PASSWORD || 'doc123', role: 'doctor', displayName: 'Dr. Anand Kulkarni', stationId: 'st_gen_1', department: 'general' },
      { id: 'u_dr_lab', username: 'dr_lab', password: process.env.DOCTOR_INITIAL_PASSWORD || 'doc123', role: 'doctor', displayName: 'Dr. Meera Deshmukh', stationId: 'st_lab_1', department: 'lab' },
      { id: 'u_dr_pharm', username: 'dr_pharm', password: process.env.DOCTOR_INITIAL_PASSWORD || 'doc123', role: 'doctor', displayName: 'Pharmacist Ramesh Gowda', stationId: 'st_pharm_1', department: 'pharmacy' },
    ];

    const seedCreatedAt = new Date().toISOString();
    const insertUser = this.db.prepare(`
      INSERT INTO users (id, username, password_hash, role, display_name, station_id, department, approval_status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', ?)
    `);
    for (const u of seedUsers) {
      insertUser.run(u.id, u.username, hashPassword(u.password), u.role, u.displayName, u.stationId, u.department, seedCreatedAt);
    }

    const baseTime = Date.UTC(2026, 11, 9, 9, 0, 0);
    const seedTokens: Array<{
      id: string;
      tokenNumber: string;
      patientName: string;
      age: number;
      phone: string | null;
      preferredLang: SpeechLang;
      buddyGroupId: string | null;
      requiredStations: Department[];
      completedStations: Department[];
      currentDepartment: Department;
      assignedStationId: string;
      status: TokenStatus;
      lastCheckpointNodeId: string;
      offsetSec: number;
    }> = [
      // Vitals Booth 1 (Amber ~10m)
      { id: 'tok_c101', tokenNumber: 'C-101', patientName: 'Lakshmi Devi', age: 62, phone: '9845011101', preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'eye', 'pharmacy'], completedStations: [], currentDepartment: 'vitals', assignedStationId: 'st_vitals_1', status: 'in_service', lastCheckpointNodeId: 'cp_central', offsetSec: 10 },
      { id: 'tok_c102', tokenNumber: 'C-102', patientName: 'Raju Naik', age: 41, phone: '9845011102', preferredLang: 'kn-IN', buddyGroupId: 'FAM-102', requiredStations: ['vitals', 'general', 'pharmacy'], completedStations: [], currentDepartment: 'vitals', assignedStationId: 'st_vitals_1', status: 'waiting', lastCheckpointNodeId: 'entry', offsetSec: 20 },
      { id: 'tok_c103', tokenNumber: 'C-103', patientName: 'Savita Naik', age: 68, phone: '9845011102', preferredLang: 'kn-IN', buddyGroupId: 'FAM-102', requiredStations: ['vitals', 'general', 'pharmacy'], completedStations: [], currentDepartment: 'vitals', assignedStationId: 'st_vitals_1', status: 'waiting', lastCheckpointNodeId: 'entry', offsetSec: 25 },
      { id: 'tok_c104', tokenNumber: 'C-104', patientName: 'Mohanlal Sharma', age: 54, phone: '9820011104', preferredLang: 'hi-IN', buddyGroupId: null, requiredStations: ['vitals', 'lab', 'general', 'pharmacy'], completedStations: [], currentDepartment: 'vitals', assignedStationId: 'st_vitals_1', status: 'waiting', lastCheckpointNodeId: 'cp_central', offsetSec: 30 },

      // Vitals Booth 2 (Green ~4m)
      { id: 'tok_c105', tokenNumber: 'C-105', patientName: 'Basavaraj Patil', age: 49, phone: '9845011105', preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'general', 'pharmacy'], completedStations: [], currentDepartment: 'vitals', assignedStationId: 'st_vitals_2', status: 'paging', lastCheckpointNodeId: 'cp_central', offsetSec: 35 },

      // Blood & Diagnostic Lab (Green ~9m)
      { id: 'tok_c106', tokenNumber: 'C-106', patientName: 'Sunita Verma', age: 37, phone: '9820011106', preferredLang: 'hi-IN', buddyGroupId: null, requiredStations: ['vitals', 'lab', 'pharmacy'], completedStations: ['vitals'], currentDepartment: 'lab', assignedStationId: 'st_lab_1', status: 'in_service', lastCheckpointNodeId: 'cp_central', offsetSec: 40 },
      { id: 'tok_c107', tokenNumber: 'C-107', patientName: 'Prakash Kulkarni', age: 59, phone: '9845011107', preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'lab', 'general'], completedStations: ['vitals'], currentDepartment: 'lab', assignedStationId: 'st_lab_1', status: 'waiting', lastCheckpointNodeId: 'cp_central', offsetSec: 50 },

      // Eye & Vision Booth (Red >25m: 1 in_service + 5 waiting = 28m)
      { id: 'tok_c108', tokenNumber: 'C-108', patientName: 'Kamala Bai', age: 71, phone: '9845011108', preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'eye', 'pharmacy'], completedStations: ['vitals'], currentDepartment: 'eye', assignedStationId: 'st_eye_1', status: 'in_service', lastCheckpointNodeId: 'cp_east', offsetSec: 60 },
      { id: 'tok_c109', tokenNumber: 'C-109', patientName: 'Harish Kumar', age: 46, phone: '9820011109', preferredLang: 'hi-IN', buddyGroupId: null, requiredStations: ['vitals', 'eye'], completedStations: ['vitals'], currentDepartment: 'eye', assignedStationId: 'st_eye_1', status: 'waiting', lastCheckpointNodeId: 'cp_east', offsetSec: 70 },
      { id: 'tok_c110', tokenNumber: 'C-110', patientName: 'Anitha Gowda', age: 52, phone: null, preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'eye', 'pharmacy'], completedStations: ['vitals'], currentDepartment: 'eye', assignedStationId: 'st_eye_1', status: 'waiting', lastCheckpointNodeId: 'cp_central', offsetSec: 80 },
      { id: 'tok_c111', tokenNumber: 'C-111', patientName: 'Dinesh Yadav', age: 64, phone: '9820011111', preferredLang: 'hi-IN', buddyGroupId: null, requiredStations: ['vitals', 'eye'], completedStations: ['vitals'], currentDepartment: 'eye', assignedStationId: 'st_eye_1', status: 'waiting', lastCheckpointNodeId: 'cp_east', offsetSec: 90 },
      { id: 'tok_c112', tokenNumber: 'C-112', patientName: 'Mallamma Hegde', age: 67, phone: '9845011112', preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'eye', 'pharmacy'], completedStations: ['vitals'], currentDepartment: 'eye', assignedStationId: 'st_eye_1', status: 'waiting', lastCheckpointNodeId: 'cp_central', offsetSec: 100 },
      { id: 'tok_c113', tokenNumber: 'C-113', patientName: 'Suresh Babu', age: 58, phone: '9845011113', preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'eye'], completedStations: ['vitals'], currentDepartment: 'eye', assignedStationId: 'st_eye_1', status: 'waiting', lastCheckpointNodeId: 'entry', offsetSec: 110 },

      // General Medicine Booth 1 (Red >25m: 1 in_service + 4 waiting = 27m -> connected to Eye via East Corridor)
      { id: 'tok_c114', tokenNumber: 'C-114', patientName: 'Ramesh Tiwari', age: 55, phone: '9820011114', preferredLang: 'hi-IN', buddyGroupId: null, requiredStations: ['vitals', 'general', 'pharmacy'], completedStations: ['vitals'], currentDepartment: 'general', assignedStationId: 'st_gen_1', status: 'in_service', lastCheckpointNodeId: 'cp_east', offsetSec: 120 },
      { id: 'tok_c115', tokenNumber: 'C-115', patientName: 'Shanta Devi', age: 63, phone: null, preferredLang: 'hi-IN', buddyGroupId: null, requiredStations: ['vitals', 'general', 'pharmacy'], completedStations: ['vitals'], currentDepartment: 'general', assignedStationId: 'st_gen_1', status: 'waiting', lastCheckpointNodeId: 'cp_east', offsetSec: 130 },
      { id: 'tok_c116', tokenNumber: 'C-116', patientName: 'Venkatesh Murthy', age: 48, phone: '9845011116', preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'general', 'pharmacy'], completedStations: ['vitals'], currentDepartment: 'general', assignedStationId: 'st_gen_1', status: 'waiting', lastCheckpointNodeId: 'cp_central', offsetSec: 140 },
      { id: 'tok_c117', tokenNumber: 'C-117', patientName: 'Pooja Chauhan', age: 31, phone: '9820011117', preferredLang: 'hi-IN', buddyGroupId: null, requiredStations: ['vitals', 'general', 'pharmacy'], completedStations: ['vitals'], currentDepartment: 'general', assignedStationId: 'st_gen_1', status: 'waiting', lastCheckpointNodeId: 'cp_east', offsetSec: 150 },
      { id: 'tok_c118', tokenNumber: 'C-118', patientName: 'Nagaraj Shetty', age: 44, phone: '9845011118', preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'general', 'pharmacy'], completedStations: ['vitals'], currentDepartment: 'general', assignedStationId: 'st_gen_1', status: 'waiting', lastCheckpointNodeId: 'cp_central', offsetSec: 160 },

      // General Medicine Booth 2 (Green ~6m)
      { id: 'tok_c119', tokenNumber: 'C-119', patientName: 'Kavitha Bhat', age: 39, phone: '9845011119', preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'general', 'pharmacy'], completedStations: ['vitals'], currentDepartment: 'general', assignedStationId: 'st_gen_2', status: 'waiting', lastCheckpointNodeId: 'cp_east', offsetSec: 170 },

      // Pharmacy (Green ~5m)
      { id: 'tok_c120', tokenNumber: 'C-120', patientName: 'Mahesh Gupta', age: 51, phone: '9820011120', preferredLang: 'hi-IN', buddyGroupId: null, requiredStations: ['vitals', 'general', 'pharmacy'], completedStations: ['vitals', 'general'], currentDepartment: 'pharmacy', assignedStationId: 'st_pharm_1', status: 'in_service', lastCheckpointNodeId: 'cp_east', offsetSec: 180 },
      { id: 'tok_c121', tokenNumber: 'C-121', patientName: 'Radha Krishna', age: 66, phone: '9845011121', preferredLang: 'kn-IN', buddyGroupId: null, requiredStations: ['vitals', 'eye', 'pharmacy'], completedStations: ['vitals', 'eye'], currentDepartment: 'pharmacy', assignedStationId: 'st_pharm_1', status: 'waiting', lastCheckpointNodeId: 'cp_east', offsetSec: 190 },
    ];

    const insertToken = this.db.prepare(`
      INSERT INTO tokens (
        id, token_number, patient_name, age, phone, preferred_lang, buddy_group_id,
        required_stations_json, completed_stations_json, current_department, assigned_station_id,
        status, last_checkpoint_node_id, started_at, auto_notified_next, next_alert_seq, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const t of seedTokens) {
      const ts = new Date(baseTime + t.offsetSec * 1000).toISOString();
      insertToken.run(
        t.id,
        t.tokenNumber,
        t.patientName,
        t.age,
        t.phone,
        t.preferredLang,
        t.buddyGroupId,
        JSON.stringify(t.requiredStations),
        JSON.stringify(t.completedStations),
        t.currentDepartment,
        t.assignedStationId,
        t.status,
        t.lastCheckpointNodeId,
        t.status === 'in_service' ? ts : null,
        t.status === 'paging' ? 1 : 0,
        t.status === 'paging' ? 1 : 0,
        ts,
        ts
      );
    }

    this.addGsmLog({
      tokenId: 'tok_c105',
      tokenNumber: 'C-105',
      phone: '9845011105',
      rings: 2,
      channel: 'USB-GSM + PA',
      lang: 'kn-IN',
      message: '2-ring call-to-booth alert: Token C-105 called to Vitals Booth 2',
    });
    this.addGsmLog({
      tokenId: 'tok_c102',
      tokenNumber: 'C-102',
      phone: '9845011102',
      rings: 1,
      channel: 'USB-GSM',
      lang: 'kn-IN',
      message: '1-ring registration alert: Buddy Group FAM-102 (C-102, C-103) assigned to Vitals Booth 1',
    });
  }

  public getNodes(): MapNode[] {
    const rows = this.db.prepare('SELECT * FROM map_nodes ORDER BY id').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      label: String(r.label),
      nodeType: String(r.node_type) as MapNode['nodeType'],
      x: Number(r.x),
      y: Number(r.y),
      floorZoneColor: String(r.floor_zone_color),
      floorZoneShape: String(r.floor_zone_shape),
      landmarkCue: String(r.landmark_cue),
    }));
  }

  public getEdges(): MapEdge[] {
    const rows = this.db.prepare('SELECT * FROM map_edges ORDER BY id').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      fromNodeId: String(r.from_node_id),
      toNodeId: String(r.to_node_id),
      distanceMeters: Number(r.distance_meters),
      corridorName: String(r.corridor_name),
      blocked: Boolean(r.blocked),
    }));
  }

  public getStations(): Station[] {
    const rows = this.db.prepare('SELECT * FROM stations ORDER BY department, id').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      department: String(r.department) as Department,
      nodeId: String(r.node_id),
      avgServiceSec: Number(r.avg_service_sec),
      isOpen: Boolean(r.is_open),
      doctorName: String(r.doctor_name),
    }));
  }

  private mapTokenRow(r: Record<string, unknown>): Token {
    return {
      id: String(r.id),
      tokenNumber: String(r.token_number),
      patientName: String(r.patient_name),
      age: r.age === null || r.age === undefined ? null : Number(r.age),
      phone: r.phone === null || r.phone === undefined ? null : String(r.phone),
      preferredLang: String(r.preferred_lang) as SpeechLang,
      buddyGroupId: r.buddy_group_id ? String(r.buddy_group_id) : null,
      requiredStations: JSON.parse(String(r.required_stations_json)) as Department[],
      completedStations: JSON.parse(String(r.completed_stations_json)) as Department[],
      currentDepartment: r.current_department ? (String(r.current_department) as Department) : null,
      assignedStationId: r.assigned_station_id ? String(r.assigned_station_id) : null,
      status: String(r.status) as TokenStatus,
      lastCheckpointNodeId: String(r.last_checkpoint_node_id),
      startedAt: r.started_at ? String(r.started_at) : null,
      autoNotifiedNext: Boolean(r.auto_notified_next),
      nextAlertSeq: Number(r.next_alert_seq ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  public getTokens(): Token[] {
    const rows = this.db.prepare('SELECT * FROM tokens ORDER BY created_at ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTokenRow(r));
  }

  public findTokenByIdentifier(identifier: string): Token | null {
    const cleaned = identifier.trim();
    if (!cleaned) return null;
    const row = this.db
      .prepare('SELECT * FROM tokens WHERE id = ? OR UPPER(token_number) = UPPER(?) LIMIT 1')
      .get(cleaned, cleaned) as Record<string, unknown> | undefined;
    return row ? this.mapTokenRow(row) : null;
  }

  public getNextTokenNumber(): string {
    const rows = this.db.prepare('SELECT token_number FROM tokens').all() as Array<{ token_number: string }>;
    let maxNum = 100;
    for (const r of rows) {
      const m = /^C-(\d+)$/i.exec(r.token_number.trim());
      if (m) {
        const n = Number(m[1]);
        if (n > maxNum) maxNum = n;
      }
    }
    return `C-${maxNum + 1}`;
  }

  public addGsmLog(entry: {
    tokenId: string | null;
    tokenNumber: string;
    phone: string;
    rings: number;
    channel: string;
    lang: SpeechLang;
    message: string;
  }): GsmLogRecord {
    const id = `log_${crypto.randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO gsm_logs (id, token_id, token_number, phone, rings, channel, lang, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        entry.tokenId,
        entry.tokenNumber,
        entry.phone || 'Offline Slip / PA',
        entry.rings,
        entry.channel,
        entry.lang,
        entry.message,
        createdAt
      );
    return {
      id,
      tokenId: entry.tokenId,
      tokenNumber: entry.tokenNumber,
      phone: entry.phone || 'Offline Slip / PA',
      rings: entry.rings,
      channel: entry.channel,
      lang: entry.lang,
      message: entry.message,
      createdAt,
    };
  }

  public getGsmLogs(limit = 40): GsmLogRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM gsm_logs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      tokenId: r.token_id ? String(r.token_id) : null,
      tokenNumber: String(r.token_number),
      phone: String(r.phone),
      rings: Number(r.rings),
      channel: String(r.channel),
      lang: String(r.lang) as SpeechLang,
      message: String(r.message),
      createdAt: String(r.created_at),
    }));
  }

  private mapDoctorSummary(r: Record<string, unknown>): DoctorAccountSummary {
    return {
      id: String(r.id),
      username: String(r.username),
      role: 'doctor',
      displayName: String(r.display_name),
      stationId: r.station_id ? String(r.station_id) : null,
      department: (r.department ? String(r.department) : 'general') as Department,
      approvalStatus: (r.approval_status ? String(r.approval_status) : 'approved') as ApprovalStatus,
      createdAt: String(r.created_at || ''),
    };
  }

  public registerDoctorAccount(input: {
    username: string;
    password: string;
    displayName: string;
    department: Department;
    stationId?: string | null;
  }): { ok: true; doctor: DoctorAccountSummary } | { ok: false; error: string; status: number } {
    const cleanUsername = input.username.trim();
    const existing = this.db
      .prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1')
      .get(cleanUsername) as { id: string } | undefined;
    if (existing) {
      return { ok: false, error: 'That Doctor ID / username is already taken.', status: 409 };
    }

    const deptStations = this.getStations().filter((s) => s.department === input.department);
    let assignedStationId: string | null = deptStations[0]?.id ?? null;
    if (input.stationId) {
      const requested = deptStations.find((s) => s.id === input.stationId);
      if (!requested) {
        return {
          ok: false,
          error: 'Selected booth does not belong to the chosen department.',
          status: 400,
        };
      }
      assignedStationId = requested.id;
    }

    const id = `u_dr_${crypto.randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const passwordHash = hashPassword(input.password);

    this.db
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, display_name, station_id, department, approval_status, created_at)
         VALUES (?, ?, ?, 'doctor', ?, ?, ?, 'pending', ?)`
      )
      .run(
        id,
        cleanUsername,
        passwordHash,
        input.displayName.trim(),
        assignedStationId,
        input.department,
        createdAt
      );

    const row = this.db.prepare('SELECT * FROM users WHERE id = ? LIMIT 1').get(id) as Record<string, unknown>;
    return { ok: true, doctor: this.mapDoctorSummary(row) };
  }

  public listDoctors(): DoctorAccountSummary[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM users
         WHERE role = 'doctor'
         ORDER BY
           CASE approval_status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END ASC,
           created_at DESC,
           username ASC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDoctorSummary(r));
  }

  public updateDoctorByHost(
    userId: string,
    updates: { approvalStatus?: ApprovalStatus; stationId?: string | null }
  ): { ok: true; doctor: DoctorAccountSummary } | { ok: false; error: string; status: number } {
    const row = this.db
      .prepare("SELECT * FROM users WHERE id = ? AND role = 'doctor' LIMIT 1")
      .get(userId) as Record<string, unknown> | undefined;
    if (!row) {
      return { ok: false, error: 'Doctor account not found.', status: 404 };
    }

    const current = this.mapDoctorSummary(row);
    const nextStatus = updates.approvalStatus ?? current.approvalStatus;
    let nextStationId = current.stationId;

    if (updates.stationId !== undefined) {
      if (updates.stationId === null || updates.stationId === '') {
        nextStationId = null;
      } else {
        const st = this.getStations().find((s) => s.id === updates.stationId);
        if (!st || st.department !== current.department) {
          return {
            ok: false,
            error: `Assigned booth must belong to the ${current.department.toUpperCase()} department.`,
            status: 400,
          };
        }
        nextStationId = st.id;
      }
    }

    this.db
      .prepare('UPDATE users SET approval_status = ?, station_id = ? WHERE id = ?')
      .run(nextStatus, nextStationId, userId);

    if (nextStatus !== 'approved') {
      this.db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(userId);
    } else if (updates.stationId !== undefined) {
      this.db.prepare('UPDATE auth_sessions SET station_id = ? WHERE user_id = ?').run(nextStationId, userId);
    }

    const updated = this.db.prepare('SELECT * FROM users WHERE id = ? LIMIT 1').get(userId) as Record<string, unknown>;
    return { ok: true, doctor: this.mapDoctorSummary(updated) };
  }

  public authenticateUserDetailed(username: string, password: string):
    | {
        ok: true;
        token: string;
        user: {
          id: string;
          username: string;
          role: 'host' | 'doctor';
          displayName: string;
          stationId: string | null;
          department: Department | null;
          approvalStatus: ApprovalStatus;
        };
      }
    | { ok: false; reason: 'invalid' | 'pending' | 'rejected' } {
    const row = this.db
      .prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1')
      .get(username.trim()) as Record<string, unknown> | undefined;
    if (!row) return { ok: false, reason: 'invalid' };

    const storedHash = String(row.password_hash);
    if (!verifyPassword(password, storedHash)) return { ok: false, reason: 'invalid' };

    const approvalStatus = (row.approval_status ? String(row.approval_status) : 'approved') as ApprovalStatus;
    if (approvalStatus === 'pending') return { ok: false, reason: 'pending' };
    if (approvalStatus === 'rejected') return { ok: false, reason: 'rejected' };

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashSessionToken(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 12 * 60 * 60 * 1000).toISOString();

    const stationId = row.station_id ? String(row.station_id) : null;
    let department = row.department ? (String(row.department) as Department) : null;
    if (String(row.role) === 'doctor' && !department && stationId) {
      department = this.getStations().find((s) => s.id === stationId)?.department ?? null;
    }

    this.db
      .prepare(
        `INSERT INTO auth_sessions (token_hash, user_id, role, station_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        tokenHash,
        String(row.id),
        String(row.role),
        stationId,
        expiresAt,
        now.toISOString()
      );

    return {
      ok: true,
      token: rawToken,
      user: {
        id: String(row.id),
        username: String(row.username),
        role: String(row.role) as 'host' | 'doctor',
        displayName: String(row.display_name),
        stationId,
        department,
        approvalStatus,
      },
    };
  }

  public authenticateUser(username: string, password: string): {
    token: string;
    user: {
      id: string;
      username: string;
      role: 'host' | 'doctor';
      displayName: string;
      stationId: string | null;
      department: Department | null;
      approvalStatus: ApprovalStatus;
    };
  } | null {
    const res = this.authenticateUserDetailed(username, password);
    return res.ok ? { token: res.token, user: res.user } : null;
  }

  public getSessionByRawToken(rawToken: string): AuthSession | null {
    if (!rawToken) return null;
    const tokenHash = hashSessionToken(rawToken);
    const row = this.db
      .prepare(
        `SELECT s.token_hash, s.user_id, s.role, s.station_id, s.expires_at, u.username, u.display_name, u.department, u.approval_status
         FROM auth_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? LIMIT 1`
      )
      .get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) return null;

    if (String(row.approval_status || 'approved') !== 'approved') {
      this.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }

    if (new Date(String(row.expires_at)).getTime() < Date.now()) {
      this.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }

    const stationId = row.station_id ? String(row.station_id) : null;
    let department = row.department ? (String(row.department) as Department) : null;
    if (String(row.role) === 'doctor' && !department && stationId) {
      department = this.getStations().find((s) => s.id === stationId)?.department ?? null;
    }

    return {
      tokenHash: String(row.token_hash),
      userId: String(row.user_id),
      username: String(row.username),
      role: String(row.role) as 'host' | 'doctor',
      displayName: String(row.display_name),
      stationId,
      department,
      expiresAt: String(row.expires_at),
    };
  }

  public revokeSession(rawToken: string): void {
    if (!rawToken) return;
    const tokenHash = hashSessionToken(rawToken);
    this.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash);
  }
}
