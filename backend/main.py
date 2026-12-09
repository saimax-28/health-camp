"""CampQueue — Offline-First Health Camp Queue & Wayfinding FastAPI Backend.

Run locally on a camp laptop or Raspberry Pi over LAN:
    uvicorn backend.main:app --host 0.0.0.0 --port 8000
"""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import secrets
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

Department = Literal["vitals", "lab", "eye", "general", "pharmacy"]
TokenStatus = Literal["waiting", "paging", "in_service", "completed"]
SpeechLang = Literal["hi-IN", "kn-IN"]
NodeType = Literal["entry", "checkpoint", "booth"]

SCALE_SVG_UNITS_PER_METER = 12.0
REBALANCE_MIN_SAVINGS_SEC = 180

DEPARTMENT_LABELS: dict[str, str] = {
    "vitals": "Vitals & Screening",
    "lab": "Blood & Diagnostic Lab",
    "eye": "Eye & Vision",
    "general": "General Medicine",
    "pharmacy": "Pharmacy",
}

DEPARTMENT_LABELS_HI: dict[str, str] = {
    "vitals": "वाइटल्स और जांच",
    "lab": "ब्लड और डायग्नोस्टिक लैब",
    "eye": "नेत्र जांच",
    "general": "सामान्य चिकित्सा",
    "pharmacy": "फार्मेसी (दवाइयां)",
}

DEPARTMENT_LABELS_KN: dict[str, str] = {
    "vitals": "ವೈಟಲ್ಸ್ ಮತ್ತು ತಪಾಸಣೆ",
    "lab": "ರಕ್ತ ಮತ್ತು ರೋಗನಿರ್ಣಯ ಪ್ರಯೋಗಾಲಯ",
    "eye": "ಕಣ್ಣಿನ ತಪಾಸಣೆ",
    "general": "ಸಾಮಾನ್ಯ ವೈದ್ಯಕೀಯ",
    "pharmacy": "ಔಷಧಾಲಯ (ಫಾರ್ಮಸಿ)",
}

STATUS_LABELS: dict[str, str] = {
    "waiting": "Waiting in Queue",
    "paging": "Called / Proceed to Booth",
    "in_service": "In Consultation",
    "completed": "Visit Completed",
}

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"
DB_PATH = Path(os.getenv("CAMPQUEUE_DB_PATH", str(BASE_DIR / "campqueue.db")))


def utc_now_iso(offset_sec: int = 0) -> str:
    return (datetime.now(timezone.utc) + timedelta(seconds=offset_sec)).isoformat().replace("+00:00", "Z")


def hash_password(password: str, salt: Optional[str] = None) -> str:
    chosen_salt = salt or secrets.token_hex(16)
    derived = hashlib.scrypt(password.encode("utf-8"), salt=chosen_salt.encode("utf-8"), n=16384, r=8, p=1, dklen=64).hex()
    return f"{chosen_salt}:{derived}"


def verify_password(password: str, stored_hash: str) -> bool:
    parts = stored_hash.split(":")
    if len(parts) != 2:
        return False
    salt, expected_hex = parts
    derived = hashlib.scrypt(password.encode("utf-8"), salt=salt.encode("utf-8"), n=16384, r=8, p=1, dklen=64).hex()
    return hmac.compare_digest(derived, expected_hex)


def hash_session_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def calculate_edge_meters(ax: float, ay: float, bx: float, by: float) -> int:
    return max(3, round(math.hypot(bx - ax, by - ay) / SCALE_SVG_UNITS_PER_METER))


def init_db_and_seed() -> None:
    conn = get_conn()
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL CHECK (role IN ('host', 'doctor')),
                display_name TEXT NOT NULL,
                station_id TEXT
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
                preferred_lang TEXT NOT NULL CHECK (preferred_lang IN ('hi-IN', 'kn-IN')),
                buddy_group_id TEXT,
                required_stations_json TEXT NOT NULL,
                completed_stations_json TEXT NOT NULL,
                current_department TEXT,
                assigned_station_id TEXT,
                status TEXT NOT NULL CHECK (status IN ('waiting', 'paging', 'in_service', 'completed')),
                last_checkpoint_node_id TEXT NOT NULL,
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
                lang TEXT NOT NULL CHECK (lang IN ('hi-IN', 'kn-IN')),
                message TEXT NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY (token_id) REFERENCES tokens(id) ON DELETE SET NULL
            );
            """
        )

        cnt = conn.execute("SELECT COUNT(*) AS cnt FROM map_nodes").fetchone()["cnt"]
        if cnt > 0:
            conn.commit()
            return

        nodes = [
            ("entry", "Camp Entry & Registration", "entry", 85, 255, "#0D9488", "Circle", "Main Archway & Help Desk"),
            ("cp_central", "Central Canopy Junction", "checkpoint", 295, 255, "#0284C7", "Square", "Drinking Water & Shade Canopy"),
            ("cp_east", "East Corridor Junction", "checkpoint", 585, 255, "#0284C7", "Diamond", "Waiting Benches & PA Speaker"),
            ("n_vit_1", "Vitals Booth 1", "booth", 225, 100, "#16A34A", "Triangle", "Follow Green Triangle Tape (North-West)"),
            ("n_vit_2", "Vitals Booth 2", "booth", 425, 100, "#16A34A", "Hexagon", "Follow Green Hexagon Tape (North)"),
            ("n_lab_1", "Blood & Diagnostic Lab", "booth", 295, 410, "#D97706", "Square", "Follow Amber Square Tape (South Tent)"),
            ("n_eye_1", "Eye & Vision Booth", "booth", 585, 100, "#2563EB", "Circle", "Follow Blue Circle Tape (North-East)"),
            ("n_gen_1", "General Medicine Booth 1", "booth", 585, 410, "#0D9488", "Star", "Follow Teal Star Tape (South-East)"),
            ("n_gen_2", "General Medicine Booth 2", "booth", 805, 390, "#0D9488", "Diamond", "Follow Teal Diamond Tape (Far East)"),
            ("n_pharm_1", "Pharmacy Counter", "booth", 805, 120, "#DB2777", "Circle", "Follow Coral Circle Tape near Exit"),
        ]
        conn.executemany(
            "INSERT INTO map_nodes (id, label, node_type, x, y, floor_zone_color, floor_zone_shape, landmark_cue) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            nodes,
        )
        node_coords = {n[0]: (n[3], n[4]) for n in nodes}

        edges = [
            ("e_entry_cp", "entry", "cp_central", "Main Spine"),
            ("e_cp_vit1", "cp_central", "n_vit_1", "North-West Vitals Wing"),
            ("e_cp_vit2", "cp_central", "n_vit_2", "North Vitals Wing"),
            ("e_vit_cross", "n_vit_1", "n_vit_2", "Vitals Crosswalk"),
            ("e_cp_lab", "cp_central", "n_lab_1", "South Lab Corridor"),
            ("e_cp_east", "cp_central", "cp_east", "Central Spine"),
            ("e_east_eye", "cp_east", "n_eye_1", "East Vision Corridor"),
            ("e_east_gen1", "cp_east", "n_gen_1", "East Consult Corridor"),
            ("e_east_gen2", "cp_east", "n_gen_2", "Far-East Consult Wing"),
            ("e_gen_cross", "n_gen_1", "n_gen_2", "Consult Crosswalk"),
            ("e_east_pharm", "cp_east", "n_pharm_1", "Pharmacy Exit Wing"),
        ]
        for eid, a, b, cname in edges:
            ax, ay = node_coords[a]
            bx, by = node_coords[b]
            conn.execute(
                "INSERT INTO map_edges (id, from_node_id, to_node_id, distance_meters, corridor_name, blocked) VALUES (?, ?, ?, ?, ?, 0)",
                (eid, a, b, calculate_edge_meters(ax, ay, bx, by), cname),
            )

        stations = [
            ("st_vitals_1", "Vitals Booth 1", "vitals", "n_vit_1", 240, 1, "Dr. Kavita Rao"),
            ("st_vitals_2", "Vitals Booth 2", "vitals", "n_vit_2", 240, 1, "Nurse Sunita Patil"),
            ("st_lab_1", "Blood & Diagnostic Lab", "lab", "n_lab_1", 360, 1, "Dr. Meera Deshmukh"),
            ("st_eye_1", "Eye & Vision Booth", "eye", "n_eye_1", 300, 1, "Dr. Raghavendra Joshi"),
            ("st_gen_1", "General Medicine Booth 1", "general", "n_gen_1", 360, 1, "Dr. Anand Kulkarni"),
            ("st_gen_2", "General Medicine Booth 2", "general", "n_gen_2", 360, 1, "Dr. Farhan Ahmed"),
            ("st_pharm_1", "Pharmacy Counter", "pharmacy", "n_pharm_1", 180, 1, "Pharmacist Ramesh Gowda"),
        ]
        conn.executemany(
            "INSERT INTO stations (id, name, department, node_id, avg_service_sec, is_open, doctor_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
            stations,
        )

        host_pw = os.getenv("HOST_INITIAL_PASSWORD", "camp123")
        doc_pw = os.getenv("DOCTOR_INITIAL_PASSWORD", "doc123")
        users = [
            ("u_host", "host", hash_password(host_pw), "host", "Priya Nair (Camp Organizer)", None),
            ("u_dr_vitals", "dr_vitals", hash_password(doc_pw), "doctor", "Dr. Kavita Rao", "st_vitals_1"),
            ("u_dr_eye", "dr_eye", hash_password(doc_pw), "doctor", "Dr. Raghavendra Joshi", "st_eye_1"),
            ("u_dr_gen", "dr_gen", hash_password(doc_pw), "doctor", "Dr. Anand Kulkarni", "st_gen_1"),
            ("u_dr_lab", "dr_lab", hash_password(doc_pw), "doctor", "Dr. Meera Deshmukh", "st_lab_1"),
            ("u_dr_pharm", "dr_pharm", hash_password(doc_pw), "doctor", "Pharmacist Ramesh Gowda", "st_pharm_1"),
        ]
        conn.executemany(
            "INSERT INTO users (id, username, password_hash, role, display_name, station_id) VALUES (?, ?, ?, ?, ?, ?)",
            users,
        )

        seed_tokens = [
            ("tok_c101", "C-101", "Lakshmi Devi", 62, "9845011101", "kn-IN", None, ["vitals", "eye", "pharmacy"], [], "vitals", "st_vitals_1", "in_service", "cp_central", 10),
            ("tok_c102", "C-102", "Raju Naik", 41, "9845011102", "kn-IN", "FAM-102", ["vitals", "general", "pharmacy"], [], "vitals", "st_vitals_1", "waiting", "entry", 20),
            ("tok_c103", "C-103", "Savita Naik", 68, "9845011102", "kn-IN", "FAM-102", ["vitals", "general", "pharmacy"], [], "vitals", "st_vitals_1", "waiting", "entry", 25),
            ("tok_c104", "C-104", "Mohanlal Sharma", 54, "9820011104", "hi-IN", None, ["vitals", "lab", "general", "pharmacy"], [], "vitals", "st_vitals_1", "waiting", "cp_central", 30),
            ("tok_c105", "C-105", "Basavaraj Patil", 49, "9845011105", "kn-IN", None, ["vitals", "general", "pharmacy"], [], "vitals", "st_vitals_2", "paging", "cp_central", 35),
            ("tok_c106", "C-106", "Sunita Verma", 37, "9820011106", "hi-IN", None, ["vitals", "lab", "pharmacy"], ["vitals"], "lab", "st_lab_1", "in_service", "cp_central", 40),
            ("tok_c107", "C-107", "Prakash Kulkarni", 59, "9845011107", "kn-IN", None, ["vitals", "lab", "general"], ["vitals"], "lab", "st_lab_1", "waiting", "cp_central", 50),
            ("tok_c108", "C-108", "Kamala Bai", 71, "9845011108", "kn-IN", None, ["vitals", "eye", "pharmacy"], ["vitals"], "eye", "st_eye_1", "in_service", "cp_east", 60),
            ("tok_c109", "C-109", "Harish Kumar", 46, "9820011109", "hi-IN", None, ["vitals", "eye"], ["vitals"], "eye", "st_eye_1", "waiting", "cp_east", 70),
            ("tok_c110", "C-110", "Anitha Gowda", 52, None, "kn-IN", None, ["vitals", "eye", "pharmacy"], ["vitals"], "eye", "st_eye_1", "waiting", "cp_central", 80),
            ("tok_c111", "C-111", "Dinesh Yadav", 64, "9820011111", "hi-IN", None, ["vitals", "eye"], ["vitals"], "eye", "st_eye_1", "waiting", "cp_east", 90),
            ("tok_c112", "C-112", "Mallamma Hegde", 67, "9845011112", "kn-IN", None, ["vitals", "eye", "pharmacy"], ["vitals"], "eye", "st_eye_1", "waiting", "cp_central", 100),
            ("tok_c113", "C-113", "Suresh Babu", 58, "9845011113", "kn-IN", None, ["vitals", "eye"], ["vitals"], "eye", "st_eye_1", "waiting", "entry", 110),
            ("tok_c114", "C-114", "Ramesh Tiwari", 55, "9820011114", "hi-IN", None, ["vitals", "general", "pharmacy"], ["vitals"], "general", "st_gen_1", "in_service", "cp_east", 120),
            ("tok_c115", "C-115", "Shanta Devi", 63, None, "hi-IN", None, ["vitals", "general", "pharmacy"], ["vitals"], "general", "st_gen_1", "waiting", "cp_east", 130),
            ("tok_c116", "C-116", "Venkatesh Murthy", 48, "9845011116", "kn-IN", None, ["vitals", "general", "pharmacy"], ["vitals"], "general", "st_gen_1", "waiting", "cp_central", 140),
            ("tok_c117", "C-117", "Pooja Chauhan", 31, "9820011117", "hi-IN", None, ["vitals", "general", "pharmacy"], ["vitals"], "general", "st_gen_1", "waiting", "cp_east", 150),
            ("tok_c118", "C-118", "Nagaraj Shetty", 44, "9845011118", "kn-IN", None, ["vitals", "general", "pharmacy"], ["vitals"], "general", "st_gen_1", "waiting", "cp_central", 160),
            ("tok_c119", "C-119", "Kavitha Bhat", 39, "9845011119", "kn-IN", None, ["vitals", "general", "pharmacy"], ["vitals"], "general", "st_gen_2", "waiting", "cp_east", 170),
            ("tok_c120", "C-120", "Mahesh Gupta", 51, "9820011120", "hi-IN", None, ["vitals", "general", "pharmacy"], ["vitals", "general"], "pharmacy", "st_pharm_1", "in_service", "cp_east", 180),
            ("tok_c121", "C-121", "Radha Krishna", 66, "9845011121", "kn-IN", None, ["vitals", "eye", "pharmacy"], ["vitals", "eye"], "pharmacy", "st_pharm_1", "waiting", "cp_east", 190),
        ]
        for tid, tnum, name, age, phone, lang, buddy, req, comp, dept, sid, status, cp, offset in seed_tokens:
            ts = utc_now_iso(offset)
            conn.execute(
                """
                INSERT INTO tokens (
                    id, token_number, patient_name, age, phone, preferred_lang, buddy_group_id,
                    required_stations_json, completed_stations_json, current_department, assigned_station_id,
                    status, last_checkpoint_node_id, auto_notified_next, next_alert_seq, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    tid, tnum, name, age, phone, lang, buddy,
                    json.dumps(req), json.dumps(comp), dept, sid,
                    status, cp, 1 if status == "paging" else 0, 1 if status == "paging" else 0, ts, ts,
                ),
            )

        conn.execute(
            "INSERT INTO gsm_logs (id, token_id, token_number, phone, rings, channel, lang, message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ("log_seed_1", "tok_c105", "C-105", "9845011105", 2, "USB-GSM + PA", "kn-IN", "2-ring call-to-booth alert: Token C-105 called to Vitals Booth 2", utc_now_iso()),
        )
        conn.commit()
    finally:
        conn.close()


def a_star_path(nodes: list[dict], edges: list[dict], start_id: str, goal_id: str) -> dict:
    node_map = {n["id"]: n for n in nodes}
    start = node_map.get(start_id)
    goal = node_map.get(goal_id)
    if not start or not goal:
        return {"pathIds": [], "distanceMeters": 0, "walkingSeconds": 0, "landmarkCues": []}
    if start_id == goal_id:
        return {
            "pathIds": [start_id],
            "distanceMeters": 0,
            "walkingSeconds": 0,
            "landmarkCues": [start["landmarkCue"]] if start["landmarkCue"] else [],
        }

    adj: dict[str, list[tuple[str, int]]] = {n["id"]: [] for n in nodes}
    for e in edges:
        if e["blocked"]:
            continue
        if e["fromNodeId"] in node_map and e["toNodeId"] in node_map:
            adj[e["fromNodeId"]].append((e["toNodeId"], e["distanceMeters"]))
            adj[e["toNodeId"]].append((e["fromNodeId"], e["distanceMeters"]))

    def h(nid: str) -> float:
        a = node_map[nid]
        return math.hypot(goal["x"] - a["x"], goal["y"] - a["y"]) / SCALE_SVG_UNITS_PER_METER

    open_set = {start_id}
    came_from: dict[str, str] = {}
    g_score = {n["id"]: float("inf") for n in nodes}
    f_score = {n["id"]: float("inf") for n in nodes}
    g_score[start_id] = 0.0
    f_score[start_id] = h(start_id)

    while open_set:
        current = min(open_set, key=lambda nid: f_score[nid])
        if current == goal_id:
            path_ids = [current]
            while current in came_from:
                current = came_from[current]
                path_ids.insert(0, current)
            dist_m = round(g_score[goal_id])
            cues: list[str] = []
            for pid in path_ids:
                cue = node_map[pid]["landmarkCue"]
                if cue and cue not in cues:
                    cues.append(cue)
            return {
                "pathIds": path_ids,
                "distanceMeters": dist_m,
                "walkingSeconds": round(dist_m * 1.1),
                "landmarkCues": cues,
            }

        open_set.remove(current)
        for neighbor, weight in adj[current]:
            tentative_g = g_score[current] + weight
            if tentative_g < g_score[neighbor]:
                came_from[neighbor] = current
                g_score[neighbor] = tentative_g
                f_score[neighbor] = tentative_g + h(neighbor)
                open_set.add(neighbor)

    fallback = calculate_edge_meters(start["x"], start["y"], goal["x"], goal["y"])
    return {
        "pathIds": [start_id, goal_id],
        "distanceMeters": fallback,
        "walkingSeconds": round(fallback * 1.2),
        "landmarkCues": [c for c in (start["landmarkCue"], goal["landmarkCue"]) if c],
    }


def compute_booth_metrics(station: dict, tokens: list[dict]) -> dict:
    st_tokens = [t for t in tokens if t["assignedStationId"] == station["id"] and t["status"] != "completed"]
    waiting = sum(1 for t in st_tokens if t["status"] == "waiting")
    paging = sum(1 for t in st_tokens if t["status"] == "paging")
    in_service = sum(1 for t in st_tokens if t["status"] == "in_service")
    wait_sec = (waiting + paging) * station["avgServiceSec"] + (round(station["avgServiceSec"] * 0.5) if in_service else 0)
    wait_min = round(wait_sec / 60)
    if wait_min < 10:
        congestion, label = "green", "Smooth (<10m)"
    elif wait_min <= 25:
        congestion, label = "amber", "Moderate (10-25m)"
    else:
        congestion, label = "red", "Congested (>25m)"

    return {
        "stationId": station["id"],
        "stationName": station["name"],
        "department": station["department"],
        "nodeId": station["nodeId"],
        "waitingCount": waiting,
        "pagingCount": paging,
        "inServiceCount": in_service,
        "activeCount": waiting + paging + in_service,
        "estimatedWaitSec": wait_sec,
        "estimatedWaitMinutes": wait_min,
        "congestion": congestion,
        "congestionLabel": label,
    }


def detect_corridor_warnings(stations: list[dict], nodes: list[dict], edges: list[dict], tokens: list[dict]) -> list[dict]:
    metrics_by_st = {s["id"]: compute_booth_metrics(s, tokens) for s in stations}
    station_by_node = {s["nodeId"]: s for s in stations}
    node_by_id = {n["id"]: n for n in nodes}
    adj: dict[str, list[tuple[str, str]]] = {n["id"]: [] for n in nodes}
    for e in edges:
        if not e["blocked"]:
            adj.setdefault(e["fromNodeId"], []).append((e["toNodeId"], e["corridorName"]))
            adj.setdefault(e["toNodeId"], []).append((e["fromNodeId"], e["corridorName"]))

    warnings: list[dict] = []
    seen: set[str] = set()
    for st_a in stations:
        m_a = metrics_by_st[st_a["id"]]
        if m_a["congestion"] != "red":
            continue
        for h1, cname in adj.get(st_a["nodeId"], []):
            direct = station_by_node.get(h1)
            if direct and direct["id"] != st_a["id"] and metrics_by_st[direct["id"]]["congestion"] == "red":
                pair = "::".join(sorted([st_a["id"], direct["id"]]))
                if pair not in seen:
                    seen.add(pair)
                    m_b = metrics_by_st[direct["id"]]
                    warnings.append({
                        "id": f"warn_{pair}",
                        "boothAId": st_a["id"],
                        "boothAName": st_a["name"],
                        "boothBId": direct["id"],
                        "boothBName": direct["name"],
                        "corridorLabel": cname,
                        "message": f"Corridor Congestion Warning: {st_a['name']} ({m_a['estimatedWaitMinutes']}m) and {direct['name']} ({m_b['estimatedWaitMinutes']}m) both exceed 25m wait along {cname}.",
                    })
            mid = node_by_id.get(h1)
            if mid and mid["nodeType"] != "booth":
                for h2, _ in adj.get(mid["id"], []):
                    conn_st = station_by_node.get(h2)
                    if conn_st and conn_st["id"] != st_a["id"] and metrics_by_st[conn_st["id"]]["congestion"] == "red":
                        pair = "::".join(sorted([st_a["id"], conn_st["id"]]))
                        if pair not in seen:
                            seen.add(pair)
                            m_b = metrics_by_st[conn_st["id"]]
                            warnings.append({
                                "id": f"warn_{pair}",
                                "boothAId": st_a["id"],
                                "boothAName": st_a["name"],
                                "boothBId": conn_st["id"],
                                "boothBName": conn_st["name"],
                                "corridorLabel": mid["label"],
                                "message": f"Corridor Congestion Warning: {st_a['name']} ({m_a['estimatedWaitMinutes']}m) and {conn_st['name']} ({m_b['estimatedWaitMinutes']}m) both exceed 25m wait near {mid['label']}.",
                            })
    return warnings


def choose_best_station(
    department: str,
    current_node_id: str,
    stations: list[dict],
    nodes: list[dict],
    edges: list[dict],
    tokens: list[dict],
    exclude_ids: Optional[set[str]] = None,
) -> Optional[dict]:
    candidates = [s for s in stations if s["department"] == department and s["isOpen"]]
    if not candidates:
        return None
    filtered = [t for t in tokens if not exclude_ids or t["id"] not in exclude_ids]
    best = None
    for st in candidates:
        m = compute_booth_metrics(st, filtered)
        route = a_star_path(nodes, edges, current_node_id, st["nodeId"])
        walk_pen = round(route["distanceMeters"] * 1.5)
        score = m["estimatedWaitSec"] + walk_pen
        if best is None or score < best["totalScoreSec"]:
            best = {
                "station": st,
                "estimatedWaitSec": m["estimatedWaitSec"],
                "walkingDistanceMeters": route["distanceMeters"],
                "walkingPenaltySec": walk_pen,
                "totalScoreSec": score,
                "route": route,
            }
    return best


def rebalance_waiting_tokens(stations: list[dict], nodes: list[dict], edges: list[dict], tokens: list[dict]) -> list[dict]:
    st_by_id = {s["id"]: s for s in stations}
    working = [dict(t) for t in tokens]
    moves: list[dict] = []
    processed: set[str] = set()
    waiting = sorted(
        [t for t in working if t["status"] == "waiting" and t["assignedStationId"] and t["currentDepartment"]],
        key=lambda t: t["createdAt"],
        reverse=True,
    )
    for tok in waiting:
        ukey = f"group:{tok['buddyGroupId']}" if tok["buddyGroupId"] else f"token:{tok['id']}"
        if ukey in processed:
            continue
        processed.add(ukey)
        members = (
            [
                m for m in working
                if m["buddyGroupId"] == tok["buddyGroupId"]
                and m["status"] == "waiting"
                and m["currentDepartment"] == tok["currentDepartment"]
                and m["assignedStationId"] == tok["assignedStationId"]
            ]
            if tok["buddyGroupId"]
            else [tok]
        )
        if not members:
            continue
        cur_st = st_by_id.get(tok["assignedStationId"])
        if not cur_st:
            continue
        mids = {m["id"] for m in members}
        cur_metrics = compute_booth_metrics(cur_st, [t for t in working if t["id"] not in mids])
        cur_route = a_star_path(nodes, edges, tok["lastCheckpointNodeId"], cur_st["nodeId"])
        cur_score = cur_metrics["estimatedWaitSec"] + round(cur_route["distanceMeters"] * 1.5)
        best = choose_best_station(tok["currentDepartment"], tok["lastCheckpointNodeId"], stations, nodes, edges, working, mids)
        if best and best["station"]["id"] != cur_st["id"] and (cur_score - best["totalScoreSec"]) >= REBALANCE_MIN_SAVINGS_SEC:
            for m in members:
                m["assignedStationId"] = best["station"]["id"]
            moves.append({
                "tokenIds": [m["id"] for m in members],
                "tokenNumbers": [m["tokenNumber"] for m in members],
                "buddyGroupId": tok["buddyGroupId"],
                "department": tok["currentDepartment"],
                "fromStationId": cur_st["id"],
                "fromStationName": cur_st["name"],
                "toStationId": best["station"]["id"],
                "toStationName": best["station"]["name"],
                "savedSeconds": cur_score - best["totalScoreSec"],
            })
    return moves


def build_speech_messages(
    token_number: str,
    station_name: str,
    department: Optional[str],
    status: str,
    queue_position: Optional[int],
    wait_min: int,
) -> tuple[str, str]:
    dept_hi = DEPARTMENT_LABELS_HI.get(department or "", "")
    dept_kn = DEPARTMENT_LABELS_KN.get(department or "", "")
    if status == "completed":
        return (
            f"टोकन नंबर {token_number}। आपकी स्वास्थ्य जांच पूरी हो गई है। धन्यवाद।",
            f"ಟೋಕನ್ ಸಂಖ್ಯೆ {token_number}. ನಿಮ್ಮ ಆರೋಗ್ಯ ತಪಾಸಣೆ ಪೂರ್ಣಗೊಂಡಿದೆ. ಧನ್ಯವಾದಗಳು.",
        )
    if status == "paging":
        return (
            f"ध्यान दें। टोकन नंबर {token_number}, कृपया अभी {station_name}, {dept_hi} पर जाएं। अब आपकी बारी है।",
            f"ಗಮನಿಸಿ. ಟೋಕನ್ ಸಂಖ್ಯೆ {token_number}, ದಯವಿಟ್ಟು ತಕ್ಷಣ {station_name}, {dept_kn} ಗೆ ಬನ್ನಿ. ಈಗ ನಿಮ್ಮ ಸರದಿ.",
        )
    if status == "in_service":
        return (
            f"टोकन नंबर {token_number}, आपकी जांच {station_name} में चल रही है।",
            f"ಟೋಕನ್ ಸಂಖ್ಯೆ {token_number}, ನಿಮ್ಮ ತಪಾಸಣೆ {station_name} ನಲ್ಲಿ ನಡೆಯುತ್ತಿದೆ.",
        )
    pos_hi = "आप लाइन में पहले नंबर पर हैं" if queue_position == 1 else f"आप लाइन में नंबर {queue_position or 1} पर हैं"
    pos_kn = "ನೀವು ಸರದಿಯಲ್ಲಿ ಮೊದಲ ಸ್ಥಾನದಲ್ಲಿದ್ದೀರಿ" if queue_position == 1 else f"ನೀವು ಸರದಿಯಲ್ಲಿ {queue_position or 1} ನೇ ಸ್ಥಾನದಲ್ಲಿದ್ದೀರಿ"
    return (
        f"टोकन नंबर {token_number}। {pos_hi}। आपका अगला बूथ {station_name}, {dept_hi} है। अनुमानित प्रतीक्षा समय {wait_min} मिनट है।",
        f"ಟೋಕನ್ ಸಂಖ್ಯೆ {token_number}. {pos_kn}. ನಿಮ್ಮ ಮುಂದಿನ ಬೂತ್ {station_name}, {dept_kn}. ಅಂದಾಜು ಕಾಯುವ ಸಮಯ {wait_min} ನಿಮಿಷಗಳು.",
    )


def load_all(conn: sqlite3.Connection) -> tuple[list[dict], list[dict], list[dict], list[dict]]:
    nodes = [
        {
            "id": r["id"], "label": r["label"], "nodeType": r["node_type"],
            "x": r["x"], "y": r["y"], "floorZoneColor": r["floor_zone_color"],
            "floorZoneShape": r["floor_zone_shape"], "landmarkCue": r["landmark_cue"],
        }
        for r in conn.execute("SELECT * FROM map_nodes ORDER BY id").fetchall()
    ]
    edges = [
        {
            "id": r["id"], "fromNodeId": r["from_node_id"], "toNodeId": r["to_node_id"],
            "distanceMeters": r["distance_meters"], "corridorName": r["corridor_name"], "blocked": bool(r["blocked"]),
        }
        for r in conn.execute("SELECT * FROM map_edges ORDER BY id").fetchall()
    ]
    stations = [
        {
            "id": r["id"], "name": r["name"], "department": r["department"],
            "nodeId": r["node_id"], "avgServiceSec": r["avg_service_sec"],
            "isOpen": bool(r["is_open"]), "doctorName": r["doctor_name"],
        }
        for r in conn.execute("SELECT * FROM stations ORDER BY department, id").fetchall()
    ]
    tokens = [row_to_token(r) for r in conn.execute("SELECT * FROM tokens ORDER BY created_at ASC").fetchall()]
    return nodes, edges, stations, tokens


def row_to_token(r: sqlite3.Row) -> dict:
    return {
        "id": r["id"],
        "tokenNumber": r["token_number"],
        "patientName": r["patient_name"],
        "age": r["age"],
        "phone": r["phone"],
        "preferredLang": r["preferred_lang"],
        "buddyGroupId": r["buddy_group_id"],
        "requiredStations": json.loads(r["required_stations_json"]),
        "completedStations": json.loads(r["completed_stations_json"]),
        "currentDepartment": r["current_department"],
        "assignedStationId": r["assigned_station_id"],
        "status": r["status"],
        "lastCheckpointNodeId": r["last_checkpoint_node_id"],
        "autoNotifiedNext": bool(r["auto_notified_next"]),
        "nextAlertSeq": r["next_alert_seq"],
        "createdAt": r["created_at"],
        "updatedAt": r["updated_at"],
    }


def build_patient_view(tok: dict, all_tokens: list[dict], stations: list[dict], nodes: list[dict], edges: list[dict]) -> dict:
    st_by_id = {s["id"]: s for s in stations}
    node_by_id = {n["id"]: n for n in nodes}
    assigned_st = st_by_id.get(tok["assignedStationId"]) if tok["assignedStationId"] else None
    booth_node = node_by_id.get(assigned_st["nodeId"]) if assigned_st else None
    from_node = node_by_id.get(tok["lastCheckpointNodeId"]) or nodes[0]

    q_pos: Optional[int] = None
    q_text = "Visit Completed"
    wait_min = 0
    if tok["status"] != "completed" and assigned_st:
        order = {"in_service": 0, "paging": 1, "waiting": 2, "completed": 3}
        booth_q = sorted(
            [t for t in all_tokens if t["assignedStationId"] == assigned_st["id"] and t["status"] != "completed"],
            key=lambda x: (order[x["status"]], x["createdAt"]),
        )
        if tok["status"] == "in_service":
            q_pos, q_text, wait_min = 0, "In Consultation Now", 0
        elif tok["status"] == "paging":
            q_pos, q_text, wait_min = 1, "Your Turn Now", 0
        else:
            wp = [t for t in booth_q if t["status"] in ("paging", "waiting")]
            idx = next((i for i, t in enumerate(wp) if t["id"] == tok["id"]), len(wp))
            rank = idx + 1
            in_srv = 1 if any(t["status"] == "in_service" for t in booth_q) else 0
            q_pos = rank
            q_text = "#1 Next Up" if rank == 1 else f"#{rank} in line"
            wait_sec = (rank - 1) * assigned_st["avgServiceSec"] + in_srv * round(assigned_st["avgServiceSec"] * 0.5)
            wait_min = max(1, round(wait_sec / 60))

    remaining = [{"department": d, "label": DEPARTMENT_LABELS[d]} for d in tok["requiredStations"] if d not in tok["completedStations"]]
    route = (
        a_star_path(nodes, edges, from_node["id"], booth_node["id"])
        if from_node and booth_node and tok["status"] != "completed"
        else {"pathIds": [from_node["id"]] if from_node else [], "distanceMeters": 0, "walkingSeconds": 0, "landmarkCues": []}
    )
    buddy_members = (
        [{"tokenId": t["id"], "tokenNumber": t["tokenNumber"], "patientName": t["patientName"]}
         for t in all_tokens if t["buddyGroupId"] == tok["buddyGroupId"] and t["id"] != tok["id"]]
        if tok["buddyGroupId"]
        else []
    )
    dept_label = DEPARTMENT_LABELS.get(tok["currentDepartment"] or "", "All Stations Completed")
    next_station_name = assigned_st["name"] if assigned_st else "Exit / Camp Complete"
    speech_hi, speech_kn = build_speech_messages(tok["tokenNumber"], next_station_name, tok["currentDepartment"], tok["status"], q_pos, wait_min)

    return {
        "tokenId": tok["id"],
        "tokenNumber": tok["tokenNumber"],
        "patientName": tok["patientName"],
        "preferredLang": tok["preferredLang"],
        "buddyGroupId": tok["buddyGroupId"],
        "buddyMembers": buddy_members,
        "queuePosition": q_pos,
        "queuePositionText": q_text,
        "estimatedWaitMinutes": wait_min,
        "assignedDepartment": tok["currentDepartment"],
        "assignedDepartmentLabel": dept_label,
        "status": tok["status"],
        "statusLabel": STATUS_LABELS[tok["status"]],
        "nextStationName": next_station_name,
        "nextStationId": assigned_st["id"] if assigned_st else None,
        "remainingStations": remaining,
        "completedStations": tok["completedStations"],
        "requiredStations": tok["requiredStations"],
        "floorZoneColor": booth_node["floorZoneColor"] if booth_node else "#0D9488",
        "floorZoneShape": booth_node["floorZoneShape"] if booth_node else "Circle",
        "lastCheckpointNodeId": from_node["id"],
        "lastCheckpointLabel": from_node["label"],
        "navigation": {
            "fromNodeId": from_node["id"],
            "fromNodeLabel": from_node["label"],
            "toNodeId": booth_node["id"] if booth_node else None,
            "toNodeLabel": booth_node["label"] if booth_node else "Exit",
            "pathIds": route["pathIds"],
            "distanceMeters": route["distanceMeters"],
            "walkingSeconds": route["walkingSeconds"],
            "landmarkCues": route["landmarkCues"],
        },
        "autoNotifiedNext": tok["autoNotifiedNext"],
        "nextAlertSeq": tok["nextAlertSeq"],
        "speechHi": speech_hi,
        "speechKn": speech_kn,
        "updatedAt": tok["updatedAt"],
    }


# --- Pydantic v2 Request Models ---
class LoginBody(BaseModel):
    username: str = Field(..., min_length=1)
    password: str = Field(..., min_length=1)


class MemberInput(BaseModel):
    patientName: str = Field(..., min_length=1)
    age: Optional[int] = Field(default=None, ge=1, le=120)
    phone: Optional[str] = None
    preferredLang: SpeechLang = "kn-IN"


class CreateTokensBody(BaseModel):
    requiredStations: list[Department] = Field(..., min_length=1)
    preferredLang: SpeechLang = "kn-IN"
    patientName: Optional[str] = None
    age: Optional[int] = Field(default=None, ge=1, le=120)
    phone: Optional[str] = None
    members: Optional[list[MemberInput]] = None


class AdvanceBody(BaseModel):
    action: Literal["page", "start", "done"]


class CheckpointScanBody(BaseModel):
    tokenIdentifier: str = Field(..., min_length=1)
    checkpointNodeId: str = Field(..., min_length=1)


class NodeMoveBody(BaseModel):
    x: float
    y: float


app = FastAPI(title="CampQueue Offline Health Camp Backend", version="1.0.0")
init_db_and_seed()


def get_current_session(authorization: Optional[str] = Header(default=None)) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Authentication required.")
    raw = authorization[7:].strip()
    thash = hash_session_token(raw)
    conn = get_conn()
    try:
        row = conn.execute(
            """
            SELECT s.token_hash, s.user_id, s.role, s.station_id, s.expires_at, u.username, u.display_name
            FROM auth_sessions s JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ? LIMIT 1
            """,
            (thash,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=401, detail="Invalid or expired session.")
        return {
            "rawToken": raw,
            "userId": row["user_id"],
            "username": row["username"],
            "role": row["role"],
            "displayName": row["display_name"],
            "stationId": row["station_id"],
        }
    finally:
        conn.close()


def require_host(session: dict = Depends(get_current_session)) -> dict:
    if session["role"] != "host":
        raise HTTPException(status_code=403, detail="Host role required.")
    return session


def require_doctor_or_host(session: dict = Depends(get_current_session)) -> dict:
    if session["role"] not in ("doctor", "host"):
        raise HTTPException(status_code=403, detail="Doctor or Host role required.")
    return session


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "engine": "fastapi-sqlite-wal", "timestamp": utc_now_iso()}


@app.post("/api/auth/login")
def login(body: LoginBody) -> dict:
    conn = get_conn()
    try:
        user = conn.execute("SELECT * FROM users WHERE username = ? LIMIT 1", (body.username.strip(),)).fetchone()
        if not user or not verify_password(body.password, user["password_hash"]):
            raise HTTPException(status_code=401, detail="Invalid username or password.")
        raw = secrets.token_hex(32)
        conn.execute(
            "INSERT INTO auth_sessions (token_hash, user_id, role, station_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (hash_session_token(raw), user["id"], user["role"], user["station_id"], utc_now_iso(12 * 3600), utc_now_iso()),
        )
        conn.commit()
        return {
            "token": raw,
            "user": {
                "id": user["id"],
                "username": user["username"],
                "role": user["role"],
                "displayName": user["display_name"],
                "stationId": user["station_id"],
            },
        }
    finally:
        conn.close()


@app.post("/api/auth/logout")
def logout(authorization: Optional[str] = Header(default=None)) -> dict:
    if authorization and authorization.startswith("Bearer "):
        conn = get_conn()
        try:
            conn.execute("DELETE FROM auth_sessions WHERE token_hash = ?", (hash_session_token(authorization[7:].strip()),))
            conn.commit()
        finally:
            conn.close()
    return {"ok": True}


@app.get("/api/public/overview")
def public_overview() -> dict:
    conn = get_conn()
    try:
        nodes, edges, stations, tokens = load_all(conn)
        metrics = [compute_booth_metrics(s, tokens) for s in stations]
        warnings = detect_corridor_warnings(stations, nodes, edges, tokens)
        active = sum(1 for t in tokens if t["status"] != "completed")
        completed = sum(1 for t in tokens if t["status"] == "completed")
        return {
            "nodes": nodes, "edges": edges, "stations": stations,
            "metrics": metrics, "corridorWarnings": warnings,
            "summary": {"activeCount": active, "completedCount": completed, "totalCount": len(tokens)},
        }
    finally:
        conn.close()


@app.get("/api/state")
def host_state(_session: dict = Depends(require_host)) -> dict:
    conn = get_conn()
    try:
        nodes, edges, stations, tokens = load_all(conn)
        metrics = [compute_booth_metrics(s, tokens) for s in stations]
        warnings = detect_corridor_warnings(stations, nodes, edges, tokens)
        suggestions = rebalance_waiting_tokens(stations, nodes, edges, tokens)
        logs = [
            {
                "id": r["id"], "tokenId": r["token_id"], "tokenNumber": r["token_number"],
                "phone": r["phone"], "rings": r["rings"], "channel": r["channel"],
                "lang": r["lang"], "message": r["message"], "createdAt": r["created_at"],
            }
            for r in conn.execute("SELECT * FROM gsm_logs ORDER BY created_at DESC LIMIT 40").fetchall()
        ]
        return {
            "nodes": nodes, "edges": edges, "stations": stations, "metrics": metrics,
            "corridorWarnings": warnings, "rebalanceSuggestions": suggestions,
            "tokens": tokens, "gsmLogs": logs,
        }
    finally:
        conn.close()


@app.get("/api/doctor/queue")
def doctor_queue(station_id: Optional[str] = Query(default=None), session: dict = Depends(require_doctor_or_host)) -> dict:
    conn = get_conn()
    try:
        _, _, stations, tokens = load_all(conn)
        target_id = station_id or session.get("stationId") or (stations[0]["id"] if stations else "")
        station = next((s for s in stations if s["id"] == target_id), stations[0] if stations else None)
        if not station:
            raise HTTPException(status_code=404, detail="No booths found.")
        st_tokens = [t for t in tokens if t["assignedStationId"] == station["id"]]
        return {
            "station": station,
            "stations": stations,
            "metrics": compute_booth_metrics(station, tokens),
            "allStationMetrics": [compute_booth_metrics(s, tokens) for s in stations],
            "activeToken": next((t for t in st_tokens if t["status"] == "in_service"), None),
            "pagingTokens": sorted([t for t in st_tokens if t["status"] == "paging"], key=lambda x: x["createdAt"]),
            "waitingTokens": sorted([t for t in st_tokens if t["status"] == "waiting"], key=lambda x: x["createdAt"]),
            "completedRecent": [t for t in tokens if station["department"] in t["completedStations"]][-8:][::-1],
        }
    finally:
        conn.close()


@app.get("/api/patients/{token_identifier}")
def get_patient(token_identifier: str) -> dict:
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM tokens WHERE id = ? OR UPPER(token_number) = UPPER(?) LIMIT 1",
            (token_identifier.strip(), token_identifier.strip()),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Token not found.")
        nodes, edges, stations, tokens = load_all(conn)
        tok = row_to_token(row)
        return {
            "patient": build_patient_view(tok, tokens, stations, nodes, edges),
            "map": {"nodes": nodes, "edges": edges, "stations": stations, "metrics": [compute_booth_metrics(s, tokens) for s in stations]},
        }
    finally:
        conn.close()


def get_optional_host_session(authorization: Optional[str] = Header(default=None)) -> Optional[dict]:
    if not authorization or not authorization.startswith("Bearer "):
        return None
    try:
        sess = get_current_session(authorization)
        return sess if sess.get("role") == "host" else None
    except HTTPException:
        return None


@app.post("/api/tokens", status_code=201)
def create_tokens(body: CreateTokensBody, host_session: Optional[dict] = Depends(get_optional_host_session)) -> dict:
    is_host = host_session is not None
    members = body.members or ([MemberInput(patientName=body.patientName.strip(), age=body.age, phone=body.phone, preferredLang=body.preferredLang)] if body.patientName and body.patientName.strip() else [])
    if not members or len(members) > 4:
        raise HTTPException(status_code=400, detail="Provide 1 to 4 patient members.")
    if not is_host and len(members) > 1:
        raise HTTPException(status_code=403, detail="Host sign-in required for multi-member Buddy-Link registration.")

    dedup_stations = list(dict.fromkeys(body.requiredStations))
    conn = get_conn()
    try:
        nodes, edges, stations, tokens = load_all(conn)
        first_dept = dedup_stations[0]
        choice = choose_best_station(first_dept, "entry", stations, nodes, edges, tokens)
        if not choice:
            raise HTTPException(status_code=400, detail=f"No open booths for {first_dept}.")

        rows = conn.execute("SELECT token_number FROM tokens").fetchall()
        max_num = 100
        for r in rows:
            val = str(r["token_number"]).upper()
            if val.startswith("C-") and val[2:].isdigit():
                max_num = max(max_num, int(val[2:]))

        buddy_id = f"FAM-{secrets.token_hex(2).upper()}" if len(members) > 1 else None
        created = []
        channel = "USB-GSM" if is_host else "Self Check-In"
        for idx, m in enumerate(members):
            max_num += 1
            tid = f"tok_{uuid.uuid4().hex[:8]}"
            tnum = f"C-{max_num}"
            ts = utc_now_iso(idx)
            clean_name = m.patientName.strip()[:80]
            clean_phone = m.phone.strip()[:20] if m.phone and m.phone.strip() else None
            conn.execute(
                """
                INSERT INTO tokens (
                    id, token_number, patient_name, age, phone, preferred_lang, buddy_group_id,
                    required_stations_json, completed_stations_json, current_department, assigned_station_id,
                    status, last_checkpoint_node_id, auto_notified_next, next_alert_seq, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', 'entry', 0, 0, ?, ?)
                """,
                (
                    tid, tnum, clean_name, m.age, clean_phone, m.preferredLang, buddy_id,
                    json.dumps(dedup_stations), "[]", first_dept, choice["station"]["id"], ts, ts,
                ),
            )
            conn.execute(
                "INSERT INTO gsm_logs (id, token_id, token_number, phone, rings, channel, lang, message, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)",
                (f"log_{uuid.uuid4().hex[:8]}", tid, tnum, clean_phone or "Offline Slip", channel, m.preferredLang, f"1-ring registration alert: {tnum} ({clean_name}) assigned to {choice['station']['name']}", ts),
            )
            created.append(row_to_token(conn.execute("SELECT * FROM tokens WHERE id = ?", (tid,)).fetchone()))
        conn.commit()
        _, _, _, all_tokens = load_all(conn)
        return {
            "createdTokens": created,
            "buddyGroupId": buddy_id,
            "assignedStation": choice["station"],
            "patientViews": [build_patient_view(t, all_tokens, stations, nodes, edges) for t in created],
            "map": {"nodes": nodes, "edges": edges, "stations": stations, "metrics": [compute_booth_metrics(s, all_tokens) for s in stations]},
        }
    finally:
        conn.close()


@app.post("/api/tokens/{token_id}/advance")
def advance_token(token_id: str, body: AdvanceBody, _session: dict = Depends(require_doctor_or_host)) -> dict:
    conn = get_conn()
    try:
        row = conn.execute("SELECT * FROM tokens WHERE id = ? OR UPPER(token_number) = UPPER(?) LIMIT 1", (token_id, token_id)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Token not found.")
        tok = row_to_token(row)
        nodes, edges, stations, tokens = load_all(conn)
        now = utc_now_iso()

        if body.action == "page":
            conn.execute("UPDATE tokens SET status = 'paging', auto_notified_next = 1, next_alert_seq = next_alert_seq + 1, updated_at = ? WHERE id = ?", (now, tok["id"]))
            conn.execute("INSERT INTO gsm_logs (id, token_id, token_number, phone, rings, channel, lang, message, created_at) VALUES (?, ?, ?, ?, 2, 'USB-GSM + PA', ?, ?, ?)",
                         (f"log_{uuid.uuid4().hex[:8]}", tok["id"], tok["tokenNumber"], tok["phone"] or "Offline Slip / PA", tok["preferredLang"], f"2-ring call-to-booth alert: {tok['tokenNumber']}", now))
            conn.commit()
            return {"token": row_to_token(conn.execute("SELECT * FROM tokens WHERE id = ?", (tok["id"],)).fetchone()), "promotedNextToken": None, "rebalanceMoves": []}

        if body.action == "start":
            conn.execute("UPDATE tokens SET status = 'in_service', auto_notified_next = 0, updated_at = ? WHERE id = ?", (now, tok["id"]))
            conn.commit()
            return {"token": row_to_token(conn.execute("SELECT * FROM tokens WHERE id = ?", (tok["id"],)).fetchone()), "promotedNextToken": None, "rebalanceMoves": []}

        prev_st_id = tok["assignedStationId"]
        prev_st = next((s for s in stations if s["id"] == prev_st_id), None)
        comp = list(dict.fromkeys(tok["completedStations"] + ([tok["currentDepartment"]] if tok["currentDepartment"] else [])))
        rem = [d for d in tok["requiredStations"] if d not in comp]
        from_node = prev_st["nodeId"] if prev_st else tok["lastCheckpointNodeId"]

        if rem:
            next_dept = rem[0]
            choice = choose_best_station(next_dept, from_node, stations, nodes, edges, tokens)
            conn.execute(
                "UPDATE tokens SET completed_stations_json = ?, current_department = ?, assigned_station_id = ?, status = 'waiting', last_checkpoint_node_id = ?, auto_notified_next = 1, next_alert_seq = next_alert_seq + 1, updated_at = ? WHERE id = ?",
                (json.dumps(comp), next_dept, choice["station"]["id"] if choice else None, from_node, now, tok["id"]),
            )
        else:
            conn.execute(
                "UPDATE tokens SET completed_stations_json = ?, current_department = NULL, assigned_station_id = NULL, status = 'completed', last_checkpoint_node_id = ?, auto_notified_next = 1, next_alert_seq = next_alert_seq + 1, updated_at = ? WHERE id = ?",
                (json.dumps(comp), from_node, now, tok["id"]),
            )

        promoted = None
        if prev_st_id:
            _, _, _, refreshed = load_all(conn)
            at_booth = sorted([t for t in refreshed if t["assignedStationId"] == prev_st_id and t["status"] != "completed"], key=lambda x: x["createdAt"])
            if not any(t["status"] in ("in_service", "paging") for t in at_booth):
                nxt = next((t for t in at_booth if t["status"] == "waiting"), None)
                if nxt:
                    conn.execute("UPDATE tokens SET status = 'paging', auto_notified_next = 1, next_alert_seq = next_alert_seq + 1, updated_at = ? WHERE id = ?", (now, nxt["id"]))
                    conn.execute("INSERT INTO gsm_logs (id, token_id, token_number, phone, rings, channel, lang, message, created_at) VALUES (?, ?, ?, ?, 2, 'Auto-Advance GSM + PA', ?, ?, ?)",
                                 (f"log_{uuid.uuid4().hex[:8]}", nxt["id"], nxt["tokenNumber"], nxt["phone"] or "Offline Slip / PA", nxt["preferredLang"], f"Auto-alerted next patient {nxt['tokenNumber']} ({nxt['patientName']})", now))
                    promoted = row_to_token(conn.execute("SELECT * FROM tokens WHERE id = ?", (nxt["id"],)).fetchone())

        _, _, _, post_tokens = load_all(conn)
        moves = rebalance_waiting_tokens(stations, nodes, edges, post_tokens)
        for mv in moves:
            for tid in mv["tokenIds"]:
                conn.execute("UPDATE tokens SET assigned_station_id = ?, updated_at = ? WHERE id = ?", (mv["toStationId"], now, tid))

        conn.commit()
        return {"token": row_to_token(conn.execute("SELECT * FROM tokens WHERE id = ?", (tok["id"],)).fetchone()), "promotedNextToken": promoted, "rebalanceMoves": moves}
    finally:
        conn.close()


@app.post("/api/rebalance")
def trigger_rebalance(_session: dict = Depends(require_host)) -> dict:
    conn = get_conn()
    try:
        nodes, edges, stations, tokens = load_all(conn)
        moves = rebalance_waiting_tokens(stations, nodes, edges, tokens)
        now = utc_now_iso()
        for mv in moves:
            for tid in mv["tokenIds"]:
                conn.execute("UPDATE tokens SET assigned_station_id = ?, updated_at = ? WHERE id = ?", (mv["toStationId"], now, tid))
        conn.commit()
        return {"moves": moves}
    finally:
        conn.close()


@app.post("/api/checkpoints/scan")
def scan_checkpoint(body: CheckpointScanBody) -> dict:
    conn = get_conn()
    try:
        row = conn.execute("SELECT * FROM tokens WHERE id = ? OR UPPER(token_number) = UPPER(?) LIMIT 1", (body.tokenIdentifier, body.tokenIdentifier)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Token not found.")
        node = conn.execute("SELECT id FROM map_nodes WHERE id = ?", (body.checkpointNodeId,)).fetchone()
        if not node:
            raise HTTPException(status_code=404, detail="Checkpoint not found.")
        conn.execute("UPDATE tokens SET last_checkpoint_node_id = ?, updated_at = ? WHERE id = ?", (body.checkpointNodeId, utc_now_iso(), row["id"]))
        conn.commit()
        nodes, edges, stations, tokens = load_all(conn)
        tok = row_to_token(conn.execute("SELECT * FROM tokens WHERE id = ?", (row["id"],)).fetchone())
        return {"patient": build_patient_view(tok, tokens, stations, nodes, edges)}
    finally:
        conn.close()


@app.patch("/api/map/nodes/{node_id}")
def move_map_node(node_id: str, body: NodeMoveBody, _session: dict = Depends(require_host)) -> dict:
    conn = get_conn()
    try:
        if not conn.execute("SELECT id FROM map_nodes WHERE id = ?", (node_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Map node not found.")
        cx = max(40, min(860, round(body.x)))
        cy = max(40, min(460, round(body.y)))
        conn.execute("UPDATE map_nodes SET x = ?, y = ? WHERE id = ?", (cx, cy, node_id))
        nodes, edges, stations, tokens = load_all(conn)
        n_by_id = {n["id"]: n for n in nodes}
        for e in edges:
            if e["fromNodeId"] == node_id or e["toNodeId"] == node_id:
                a, b = n_by_id[e["fromNodeId"]], n_by_id[e["toNodeId"]]
                conn.execute("UPDATE map_edges SET distance_meters = ? WHERE id = ?", (calculate_edge_meters(a["x"], a["y"], b["x"], b["y"]), e["id"]))
        conn.commit()
        nodes, edges, stations, tokens = load_all(conn)
        return {
            "node": n_by_id[node_id],
            "nodes": nodes,
            "edges": edges,
            "metrics": [compute_booth_metrics(s, tokens) for s in stations],
            "corridorWarnings": detect_corridor_warnings(stations, nodes, edges, tokens),
        }
    finally:
        conn.close()


@app.get("/styles.css")
def serve_styles() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "styles.css")


@app.get("/shared.js")
def serve_shared() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "shared.js")


@app.get("/")
@app.get("/index.html")
def serve_index() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")


@app.get("/host")
@app.get("/host.html")
def serve_host() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "host.html")


@app.get("/doctor")
@app.get("/doctor.html")
def serve_doctor() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "doctor.html")


@app.get("/patient")
@app.get("/patient.html")
def serve_patient() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "patient.html")
