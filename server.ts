import crypto from 'node:crypto';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { CampDatabase, type ApprovalStatus, type AuthSession } from './src/db/campDb';
import {
  buildPatientView,
  buildSpeechMessages,
  calculateEdgeMeters,
  calculateEmaServiceSec,
  chooseBestStation,
  computeBoothMetrics,
  DEPARTMENT_LABELS,
  detectCorridorWarnings,
  rebalanceWaitingTokens,
  type Department,
  type SpeechLang,
  type Token,
} from './src/lib/campEngine';

const VALID_DEPARTMENTS = new Set<Department>(['vitals', 'lab', 'eye', 'general', 'pharmacy']);
const VALID_LANGS = new Set<SpeechLang>(['hi-IN', 'kn-IN', 'en-IN']);
const VALID_APPROVAL_STATUSES = new Set<ApprovalStatus>(['pending', 'approved', 'rejected']);
const USERNAME_REGEX = /^[a-zA-Z0-9_.-]{3,32}$/;

interface AuthedRequest extends Request {
  authSession?: AuthSession;
  rawToken?: string;
}

const app = express();
const campDb = new CampDatabase();
const frontendDir = path.resolve(process.cwd(), 'frontend');

app.use(express.json({ limit: '256kb' }));

function extractBearerToken(req: Request): string {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return '';
  return header.slice(7).trim();
}

function requireRole(allowedRoles: Array<'host' | 'doctor'>) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const rawToken = extractBearerToken(req);
    const session = campDb.getSessionByRawToken(rawToken);
    if (!session) {
      res.status(401).json({ error: 'Authentication required. Please log in.' });
      return;
    }
    if (!allowedRoles.includes(session.role)) {
      res.status(403).json({ error: 'Insufficient permissions for this role.' });
      return;
    }
    req.authSession = session;
    req.rawToken = rawToken;
    next();
  };
}

function applyRebalanceMoves(): ReturnType<typeof rebalanceWaitingTokens> {
  const nodes = campDb.getNodes();
  const edges = campDb.getEdges();
  const stations = campDb.getStations();
  const tokens = campDb.getTokens();
  const moves = rebalanceWaitingTokens(stations, nodes, edges, tokens);

  if (moves.length > 0) {
    const now = new Date().toISOString();
    const updateStmt = campDb.db.prepare(
      'UPDATE tokens SET assigned_station_id = ?, updated_at = ? WHERE id = ?'
    );
    const tokenById = new Map(tokens.map((t) => [t.id, t]));
    for (const m of moves) {
      for (const tid of m.tokenIds) {
        updateStmt.run(m.toStationId, now, tid);
      }
      const firstTok = tokenById.get(m.tokenIds[0]);
      campDb.addGsmLog({
        tokenId: m.tokenIds[0],
        tokenNumber: m.tokenNumbers.join(', '),
        phone: firstTok?.phone || 'Offline Slip / PA',
        rings: 1,
        channel: 'Load Balancer',
        lang: firstTok?.preferredLang || 'kn-IN',
        message: `Auto-rebalanced ${m.tokenNumbers.join(', ')} from ${m.fromStationName} to ${m.toStationName} (saved ${Math.round(m.savedSeconds / 60)}m)`,
      });
    }
  }
  return moves;
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, engine: 'sqlite-wal', timestamp: new Date().toISOString() });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body ?? {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
    res.status(400).json({ error: 'Username and password are required.' });
    return;
  }
  const result = campDb.authenticateUserDetailed(username, password);
  if (!result.ok) {
    if (result.reason === 'pending') {
      res.status(403).json({
        error: 'Account pending host approval. Please ask the Camp Organizer to approve your Doctor ID.',
        approvalStatus: 'pending',
      });
      return;
    }
    if (result.reason === 'rejected') {
      res.status(403).json({
        error: 'Account access has been rejected or revoked by the Camp Organizer.',
        approvalStatus: 'rejected',
      });
      return;
    }
    res.status(401).json({ error: 'Invalid username or password.' });
    return;
  }
  res.json({ token: result.token, user: result.user });
});

app.post('/api/auth/logout', (req, res) => {
  const rawToken = extractBearerToken(req);
  if (rawToken) {
    campDb.revokeSession(rawToken);
  }
  res.json({ ok: true });
});

app.get('/api/auth/me', requireRole(['host', 'doctor']), (req: AuthedRequest, res) => {
  const s = req.authSession!;
  res.json({
    user: {
      id: s.userId,
      username: s.username,
      role: s.role,
      displayName: s.displayName,
      stationId: s.stationId,
      department: s.department,
    },
  });
});

app.post('/api/doctors/register', (req, res) => {
  const body = req.body ?? {};
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
  const department = typeof body.department === 'string' ? body.department.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const stationId = typeof body.stationId === 'string' && body.stationId.trim() ? body.stationId.trim() : null;

  if (!USERNAME_REGEX.test(username)) {
    res.status(400).json({
      error: 'Doctor ID must be 3-32 characters (letters, numbers, _, ., - only).',
    });
    return;
  }
  if (displayName.length < 2 || displayName.length > 80) {
    res.status(400).json({ error: 'Doctor full name must be between 2 and 80 characters.' });
    return;
  }
  if (!VALID_DEPARTMENTS.has(department as Department)) {
    res.status(400).json({ error: 'Select a valid medical field / department.' });
    return;
  }
  if (password.length < 6 || password.length > 128) {
    res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
    return;
  }

  const created = campDb.registerDoctorAccount({
    username,
    password,
    displayName,
    department: department as Department,
    stationId,
  });
  if (!created.ok) {
    res.status(created.status).json({ error: created.error });
    return;
  }

  res.status(201).json({
    doctor: created.doctor,
    message: 'Doctor account created. Pending host approval before you can sign in.',
  });
});

app.get('/api/host/doctors', requireRole(['host']), (_req, res) => {
  res.json({
    doctors: campDb.listDoctors(),
    stations: campDb.getStations(),
  });
});

app.patch('/api/host/doctors/:id', requireRole(['host']), (req, res) => {
  const body = req.body ?? {};
  const hasStatus = body.approvalStatus !== undefined;
  const hasStation = body.stationId !== undefined;

  if (!hasStatus && !hasStation) {
    res.status(400).json({ error: 'Provide approvalStatus or stationId to update.' });
    return;
  }

  let approvalStatus: ApprovalStatus | undefined;
  if (hasStatus) {
    if (typeof body.approvalStatus !== 'string' || !VALID_APPROVAL_STATUSES.has(body.approvalStatus as ApprovalStatus)) {
      res.status(400).json({ error: 'Invalid approvalStatus. Use pending, approved, or rejected.' });
      return;
    }
    approvalStatus = body.approvalStatus as ApprovalStatus;
  }

  let stationId: string | null | undefined;
  if (hasStation) {
    if (body.stationId !== null && typeof body.stationId !== 'string') {
      res.status(400).json({ error: 'stationId must be a string or null.' });
      return;
    }
    stationId = body.stationId;
  }

  const result = campDb.updateDoctorByHost(req.params.id, { approvalStatus, stationId });
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  res.json({ doctor: result.doctor });
});

app.get('/api/public/overview', (_req, res) => {
  const nodes = campDb.getNodes();
  const edges = campDb.getEdges();
  const stations = campDb.getStations();
  const tokens = campDb.getTokens();
  const metrics = stations.map((s) => computeBoothMetrics(s, tokens));
  const corridorWarnings = detectCorridorWarnings(stations, nodes, edges, tokens);
  const activeCount = tokens.filter((t) => t.status !== 'completed').length;
  const completedCount = tokens.filter((t) => t.status === 'completed').length;
  res.json({
    nodes,
    edges,
    stations,
    metrics,
    corridorWarnings,
    summary: {
      activeCount,
      completedCount,
      totalCount: tokens.length,
    },
  });
});

app.get('/api/state', requireRole(['host']), (_req, res) => {
  const nodes = campDb.getNodes();
  const edges = campDb.getEdges();
  const stations = campDb.getStations();
  const tokens = campDb.getTokens();
  const metrics = stations.map((s) => computeBoothMetrics(s, tokens));
  const corridorWarnings = detectCorridorWarnings(stations, nodes, edges, tokens);
  const rebalanceSuggestions = rebalanceWaitingTokens(stations, nodes, edges, tokens);
  const gsmLogs = campDb.getGsmLogs(40);
  const doctors = campDb.listDoctors();

  res.json({
    nodes,
    edges,
    stations,
    metrics,
    corridorWarnings,
    rebalanceSuggestions,
    tokens,
    gsmLogs,
    doctors,
  });
});

app.get('/api/doctor/queue', requireRole(['doctor', 'host']), (req: AuthedRequest, res) => {
  const allStations = campDb.getStations();
  const session = req.authSession!;
  const isDoctor = session.role === 'doctor';
  const doctorDepartment = isDoctor
    ? session.department || allStations.find((s) => s.id === session.stationId)?.department || null
    : null;

  if (isDoctor && !doctorDepartment) {
    res.status(403).json({ error: 'Doctor account is not assigned to a medical field.' });
    return;
  }

  const stations = isDoctor
    ? allStations.filter((s) => s.department === doctorDepartment)
    : allStations;

  const requestedStationId = typeof req.query.station_id === 'string' ? req.query.station_id.trim() : '';
  if (isDoctor && requestedStationId) {
    const requested = allStations.find((s) => s.id === requestedStationId);
    if (!requested) {
      res.status(404).json({ error: 'Selected medical booth not found.' });
      return;
    }
    if (requested.department !== doctorDepartment) {
      res.status(403).json({
        error: `Access restricted to ${DEPARTMENT_LABELS[doctorDepartment!]} patients and booths only.`,
      });
      return;
    }
  }

  const defaultStationId =
    (session.stationId && stations.some((s) => s.id === session.stationId) ? session.stationId : '') ||
    stations[0]?.id ||
    '';
  const targetStationId = requestedStationId || defaultStationId;

  const station = stations.find((s) => s.id === targetStationId) || stations[0];
  if (!station) {
    res.status(404).json({ error: 'No medical booths configured for your department.' });
    return;
  }

  const tokens = campDb.getTokens();
  const stationTokens = tokens.filter(
    (t) => t.assignedStationId === station.id && (!isDoctor || t.currentDepartment === doctorDepartment)
  );
  const activeTokens = stationTokens
    .filter((t) => t.status === 'in_service')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const activeToken = activeTokens[0] || null;
  const pagingTokens = stationTokens
    .filter((t) => t.status === 'paging')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const waitingTokens = stationTokens
    .filter((t) => t.status === 'waiting')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const completedRecent = tokens
    .filter((t) => t.completedStations.includes(station.department))
    .slice(-8)
    .reverse();

  const metrics = computeBoothMetrics(station, tokens);
  const allStationMetrics = stations.map((s) => computeBoothMetrics(s, tokens));

  res.json({
    doctorDepartment,
    station,
    stations,
    metrics,
    allStationMetrics,
    activeToken,
    activeTokens,
    pagingTokens,
    waitingTokens,
    completedRecent,
  });
});

app.get('/api/patients/:tokenIdentifier', (req, res) => {
  const token = campDb.findTokenByIdentifier(req.params.tokenIdentifier);
  if (!token) {
    res.status(404).json({ error: 'Token not found. Please check your Token Number or ID.' });
    return;
  }

  const nodes = campDb.getNodes();
  const edges = campDb.getEdges();
  const stations = campDb.getStations();
  const allTokens = campDb.getTokens();
  const patient = buildPatientView(token, allTokens, stations, nodes, edges);
  const metrics = stations.map((s) => computeBoothMetrics(s, allTokens));

  res.json({
    patient,
    map: { nodes, edges, stations, metrics },
  });
});

app.post('/api/tokens', (req: AuthedRequest, res) => {
  const rawToken = extractBearerToken(req);
  const hostSession = rawToken ? campDb.getSessionByRawToken(rawToken) : null;
  const isHost = Boolean(hostSession && hostSession.role === 'host');

  const body = req.body ?? {};
  let rawStations: unknown[] = Array.isArray(body.requiredStations) ? body.requiredStations : [];
  if (rawStations.length === 0 && typeof body.department === 'string') {
    rawStations = [body.department];
  }
  const requiredStations: Department[] = Array.from(
    new Set(
      rawStations.filter((d): d is Department =>
        typeof d === 'string' && VALID_DEPARTMENTS.has(d as Department)
      )
    )
  );
  if (requiredStations.length === 0) {
    res.status(400).json({ error: 'Select at least one medical station.' });
    return;
  }

  // Support either members[] (for Buddy-Link 1..4) or single patientName
  const inputMembers: Array<{ patientName: string; age: number | null; phone: string | null; preferredLang: SpeechLang }> = [];
  if (Array.isArray(body.members) && body.members.length > 0) {
    if (body.members.length > 4) {
      res.status(400).json({ error: 'Buddy-Link supports up to 4 linked family members.' });
      return;
    }
    if (!isHost && body.members.length > 1) {
      res.status(403).json({ error: 'Host sign-in required for multi-member Buddy-Link registration.' });
      return;
    }
    for (const m of body.members) {
      const name = typeof m?.patientName === 'string' ? m.patientName.trim().slice(0, 80) : '';
      if (!name) {
        res.status(400).json({ error: 'Every patient in the registration must have a name.' });
        return;
      }
      const lang: SpeechLang = VALID_LANGS.has(m?.preferredLang) ? m.preferredLang : 'kn-IN';
      const age = Number.isFinite(Number(m?.age)) && Number(m?.age) > 0 && Number(m?.age) <= 120 ? Math.round(Number(m.age)) : null;
      const phone = typeof m?.phone === 'string' && m.phone.trim() ? m.phone.trim().slice(0, 20) : null;
      inputMembers.push({ patientName: name, age, phone, preferredLang: lang });
    }
  } else {
    const name = typeof body.patientName === 'string' ? body.patientName.trim().slice(0, 80) : '';
    if (!name) {
      res.status(400).json({ error: 'Patient name is required.' });
      return;
    }
    const lang: SpeechLang = VALID_LANGS.has(body.preferredLang) ? body.preferredLang : 'kn-IN';
    const age = Number.isFinite(Number(body.age)) && Number(body.age) > 0 && Number(body.age) <= 120 ? Math.round(Number(body.age)) : null;
    const phone = typeof body.phone === 'string' && body.phone.trim() ? body.phone.trim().slice(0, 20) : null;
    inputMembers.push({ patientName: name, age, phone, preferredLang: lang });
  }

  const nodes = campDb.getNodes();
  const edges = campDb.getEdges();
  const stations = campDb.getStations();
  const existingTokens = campDb.getTokens();
  const firstDepartment = requiredStations[0];
  const bestChoice = chooseBestStation(firstDepartment, 'entry', stations, nodes, edges, existingTokens);
  if (!bestChoice) {
    res.status(400).json({ error: `No open booths available for ${DEPARTMENT_LABELS[firstDepartment]}.` });
    return;
  }

  const buddyGroupId =
    inputMembers.length > 1
      ? `FAM-${crypto.randomBytes(2).toString('hex').toUpperCase()}`
      : null;

  const createdTokens: Token[] = [];
  const insertStmt = campDb.db.prepare(`
    INSERT INTO tokens (
      id, token_number, patient_name, age, phone, preferred_lang, buddy_group_id,
      required_stations_json, completed_stations_json, current_department, assigned_station_id,
      status, last_checkpoint_node_id, auto_notified_next, next_alert_seq, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
  `);

  const baseNow = Date.now();
  inputMembers.forEach((member, idx) => {
    const id = `tok_${crypto.randomUUID().slice(0, 8)}`;
    const tokenNumber = campDb.getNextTokenNumber();
    const ts = new Date(baseNow + idx).toISOString();
    insertStmt.run(
      id,
      tokenNumber,
      member.patientName,
      member.age,
      member.phone,
      member.preferredLang,
      buddyGroupId,
      JSON.stringify(requiredStations),
      JSON.stringify([]),
      firstDepartment,
      bestChoice.station.id,
      'waiting',
      'entry',
      ts,
      ts
    );

    const created = campDb.findTokenByIdentifier(id)!;
    createdTokens.push(created);

    campDb.addGsmLog({
      tokenId: id,
      tokenNumber,
      phone: member.phone || 'Offline Slip',
      rings: 1,
      channel: isHost ? 'USB-GSM' : 'Self Check-In',
      lang: member.preferredLang,
      message: `1-ring registration alert: ${tokenNumber} (${member.patientName}) assigned to ${bestChoice.station.name}${buddyGroupId ? ` [${buddyGroupId}]` : ''}`,
    });
  });

  const allTokens = campDb.getTokens();
  const patientViews = createdTokens.map((t) => buildPatientView(t, allTokens, stations, nodes, edges));
  const metrics = stations.map((s) => computeBoothMetrics(s, allTokens));

  res.status(201).json({
    createdTokens,
    buddyGroupId,
    assignedStation: bestChoice.station,
    patientViews,
    map: { nodes, edges, stations, metrics },
  });
});

app.post('/api/tokens/:tokenId/advance', requireRole(['doctor', 'host']), (req: AuthedRequest, res) => {
  const token = campDb.findTokenByIdentifier(req.params.tokenId);
  if (!token) {
    res.status(404).json({ error: 'Token not found.' });
    return;
  }

  const action = req.body?.action;
  if (action !== 'page' && action !== 'start' && action !== 'done') {
    res.status(400).json({ error: 'Action must be "page", "start", or "done".' });
    return;
  }

  const nodes = campDb.getNodes();
  const edges = campDb.getEdges();
  const stations = campDb.getStations();
  const session = req.authSession!;
  if (session.role === 'doctor') {
    const doctorDepartment =
      session.department || stations.find((s) => s.id === session.stationId)?.department || null;
    if (!doctorDepartment || token.currentDepartment !== doctorDepartment) {
      res.status(403).json({
        error: `Access denied: this patient belongs to ${
          token.currentDepartment ? DEPARTMENT_LABELS[token.currentDepartment] : 'another stage'
        }, not your registered field (${doctorDepartment ? DEPARTMENT_LABELS[doctorDepartment] : 'unknown'}).`,
      });
      return;
    }
  }
  const now = new Date().toISOString();

  if (action === 'page') {
    const nextSeq = token.nextAlertSeq + 1;
    campDb.db
      .prepare(
        `UPDATE tokens SET status = 'paging', auto_notified_next = 1, next_alert_seq = ?, updated_at = ? WHERE id = ?`
      )
      .run(nextSeq, now, token.id);

    const st = stations.find((s) => s.id === token.assignedStationId);
    const speech = buildSpeechMessages({
      tokenNumber: token.tokenNumber,
      stationName: st?.name || 'Booth',
      department: token.currentDepartment,
      status: 'paging',
      queuePosition: 1,
      estimatedWaitMinutes: 0,
    });
    const spokenPageMsg =
      token.preferredLang === 'hi-IN'
        ? speech.speechHi
        : token.preferredLang === 'en-IN'
          ? speech.speechEn
          : speech.speechKn;
    campDb.addGsmLog({
      tokenId: token.id,
      tokenNumber: token.tokenNumber,
      phone: token.phone || 'Offline Slip / PA',
      rings: 2,
      channel: 'USB-GSM + PA',
      lang: token.preferredLang,
      message: `2-ring call-to-booth alert: ${token.tokenNumber} paged to ${st?.name || 'Booth'} — "${spokenPageMsg}"`,
    });

    const updated = campDb.findTokenByIdentifier(token.id)!;
    res.json({ token: updated, promotedNextToken: null, rebalanceMoves: [], emaUpdate: null });
    return;
  }

  if (action === 'start') {
    campDb.db
      .prepare(
        `UPDATE tokens SET status = 'in_service', started_at = ?, auto_notified_next = 0, updated_at = ? WHERE id = ?`
      )
      .run(now, now, token.id);
    const updated = campDb.findTokenByIdentifier(token.id)!;
    res.json({ token: updated, promotedNextToken: null, rebalanceMoves: [], emaUpdate: null });
    return;
  }

  // action === 'done'
  const previousStationId = token.assignedStationId;
  let stationsSnapshot = stations;
  let previousStation = stationsSnapshot.find((s) => s.id === previousStationId) || null;
  let emaUpdate: {
    stationId: string;
    stationName: string;
    previousAvgServiceSec: number;
    newAvgServiceSec: number;
    actualServiceSec: number;
  } | null = null;

  if (previousStation && token.startedAt) {
    const ema = calculateEmaServiceSec(previousStation.avgServiceSec, token.startedAt, now, 0.25);
    if (ema.updated && ema.actualSec !== null) {
      campDb.db
        .prepare('UPDATE stations SET avg_service_sec = ? WHERE id = ?')
        .run(ema.newAvgSec, previousStation.id);
      emaUpdate = {
        stationId: previousStation.id,
        stationName: previousStation.name,
        previousAvgServiceSec: previousStation.avgServiceSec,
        newAvgServiceSec: ema.newAvgSec,
        actualServiceSec: ema.actualSec,
      };
      stationsSnapshot = campDb.getStations();
      previousStation = stationsSnapshot.find((s) => s.id === previousStationId) || previousStation;
    }
  }

  const completedSet = new Set<Department>(token.completedStations);
  if (token.currentDepartment) {
    completedSet.add(token.currentDepartment);
  }
  const completedStations = Array.from(completedSet);
  const remaining = token.requiredStations.filter((d) => !completedSet.has(d));

  const currentTokens = campDb.getTokens();
  const fromNodeId = previousStation?.nodeId || token.lastCheckpointNodeId || 'entry';

  if (remaining.length > 0) {
    const nextDept = remaining[0];
    const bestChoice = chooseBestStation(nextDept, fromNodeId, stationsSnapshot, nodes, edges, currentTokens);
    const nextStationId = bestChoice?.station.id ?? null;
    const nextSeq = token.nextAlertSeq + 1;

    campDb.db
      .prepare(
        `UPDATE tokens
         SET completed_stations_json = ?, current_department = ?, assigned_station_id = ?,
             status = 'waiting', last_checkpoint_node_id = ?, started_at = NULL,
             auto_notified_next = 1, next_alert_seq = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        JSON.stringify(completedStations),
        nextDept,
        nextStationId,
        fromNodeId,
        nextSeq,
        now,
        token.id
      );

    campDb.addGsmLog({
      tokenId: token.id,
      tokenNumber: token.tokenNumber,
      phone: token.phone || 'Offline Slip / PA',
      rings: 1,
      channel: 'USB-GSM',
      lang: token.preferredLang,
      message: `1-ring next-stop alert: ${token.tokenNumber} completed ${previousStation?.name || 'station'} -> routed to ${bestChoice?.station.name || DEPARTMENT_LABELS[nextDept]}`,
    });
  } else {
    const nextSeq = token.nextAlertSeq + 1;
    campDb.db
      .prepare(
        `UPDATE tokens
         SET completed_stations_json = ?, current_department = NULL, assigned_station_id = NULL,
             status = 'completed', last_checkpoint_node_id = ?, started_at = NULL,
             auto_notified_next = 1, next_alert_seq = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(JSON.stringify(completedStations), fromNodeId, nextSeq, now, token.id);

    campDb.addGsmLog({
      tokenId: token.id,
      tokenNumber: token.tokenNumber,
      phone: token.phone || 'Offline Slip / PA',
      rings: 1,
      channel: 'PA Log',
      lang: token.preferredLang,
      message: `Visit completed: ${token.tokenNumber} (${token.patientName}) finished all camp stations.`,
    });
  }

  // Auto-promote & alert the next waiting patient at the doctor's previous booth
  let promotedNextToken: Token | null = null;
  if (previousStationId) {
    const refreshedAtBooth = campDb
      .getTokens()
      .filter((t) => t.assignedStationId === previousStationId && t.status !== 'completed')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const alreadyActiveOrPaging = refreshedAtBooth.some(
      (t) => t.status === 'in_service' || t.status === 'paging'
    );
    if (!alreadyActiveOrPaging) {
      const nextWaiting = refreshedAtBooth.find((t) => t.status === 'waiting');
      if (nextWaiting) {
        const promoSeq = nextWaiting.nextAlertSeq + 1;
        campDb.db
          .prepare(
            `UPDATE tokens
             SET status = 'paging', auto_notified_next = 1, next_alert_seq = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(promoSeq, now, nextWaiting.id);

        promotedNextToken = campDb.findTokenByIdentifier(nextWaiting.id);
        if (promotedNextToken) {
          const speech = buildSpeechMessages({
            tokenNumber: promotedNextToken.tokenNumber,
            stationName: previousStation?.name || 'Booth',
            department: promotedNextToken.currentDepartment,
            status: 'paging',
            queuePosition: 1,
            estimatedWaitMinutes: 0,
          });
          const spokenNextMsg =
            promotedNextToken.preferredLang === 'hi-IN'
              ? speech.speechHi
              : promotedNextToken.preferredLang === 'en-IN'
                ? speech.speechEn
                : speech.speechKn;
          campDb.addGsmLog({
            tokenId: promotedNextToken.id,
            tokenNumber: promotedNextToken.tokenNumber,
            phone: promotedNextToken.phone || 'Offline Slip / PA',
            rings: 2,
            channel: 'Auto-Advance GSM + PA',
            lang: promotedNextToken.preferredLang,
            message: `Auto-alerted next patient ${promotedNextToken.tokenNumber} (${promotedNextToken.patientName}) for ${previousStation?.name || 'Booth'} — "${spokenNextMsg}"`,
          });
        }
      }
    }
  }

  const rebalanceMoves = applyRebalanceMoves();
  const updated = campDb.findTokenByIdentifier(token.id)!;

  res.json({
    token: updated,
    promotedNextToken,
    rebalanceMoves,
    emaUpdate,
  });
});

app.post('/api/rebalance', requireRole(['host']), (_req, res) => {
  const moves = applyRebalanceMoves();
  res.json({ moves });
});

app.post('/api/checkpoints/scan', (req, res) => {
  const { tokenIdentifier, checkpointNodeId } = req.body ?? {};
  if (typeof tokenIdentifier !== 'string' || typeof checkpointNodeId !== 'string') {
    res.status(400).json({ error: 'tokenIdentifier and checkpointNodeId are required.' });
    return;
  }

  const token = campDb.findTokenByIdentifier(tokenIdentifier);
  if (!token) {
    res.status(404).json({ error: 'Token not found.' });
    return;
  }

  const nodes = campDb.getNodes();
  const targetNode = nodes.find((n) => n.id === checkpointNodeId);
  if (!targetNode) {
    res.status(404).json({ error: 'Checkpoint node not found on camp map.' });
    return;
  }

  const now = new Date().toISOString();
  campDb.db
    .prepare('UPDATE tokens SET last_checkpoint_node_id = ?, updated_at = ? WHERE id = ?')
    .run(targetNode.id, now, token.id);

  const updatedToken = campDb.findTokenByIdentifier(token.id)!;
  const edges = campDb.getEdges();
  const stations = campDb.getStations();
  const allTokens = campDb.getTokens();
  const patient = buildPatientView(updatedToken, allTokens, stations, nodes, edges);

  res.json({ patient });
});

app.patch('/api/map/nodes/:id', requireRole(['host']), (req, res) => {
  const nodeId = req.params.id;
  const nodes = campDb.getNodes();
  const existing = nodes.find((n) => n.id === nodeId);
  if (!existing) {
    res.status(404).json({ error: 'Map node not found.' });
    return;
  }

  const rawX = Number(req.body?.x);
  const rawY = Number(req.body?.y);
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
    res.status(400).json({ error: 'Valid numeric x and y coordinates are required.' });
    return;
  }

  const clampedX = Math.max(40, Math.min(860, Math.round(rawX)));
  const clampedY = Math.max(40, Math.min(460, Math.round(rawY)));

  campDb.db
    .prepare('UPDATE map_nodes SET x = ?, y = ? WHERE id = ?')
    .run(clampedX, clampedY, nodeId);

  const updatedNodes = campDb.getNodes();
  const nodeById = new Map(updatedNodes.map((n) => [n.id, n]));
  const edges = campDb.getEdges();
  const updateEdgeStmt = campDb.db.prepare('UPDATE map_edges SET distance_meters = ? WHERE id = ?');

  for (const e of edges) {
    if (e.fromNodeId === nodeId || e.toNodeId === nodeId) {
      const a = nodeById.get(e.fromNodeId);
      const b = nodeById.get(e.toNodeId);
      if (a && b) {
        updateEdgeStmt.run(calculateEdgeMeters(a, b), e.id);
      }
    }
  }

  const refreshedEdges = campDb.getEdges();
  const stations = campDb.getStations();
  const tokens = campDb.getTokens();
  const metrics = stations.map((s) => computeBoothMetrics(s, tokens));
  const corridorWarnings = detectCorridorWarnings(stations, updatedNodes, refreshedEdges, tokens);

  res.json({
    node: nodeById.get(nodeId),
    nodes: updatedNodes,
    edges: refreshedEdges,
    metrics,
    corridorWarnings,
  });
});

app.patch('/api/stations/:id', requireRole(['host', 'doctor']), (req: AuthedRequest, res) => {
  const stationId = req.params.id;
  const stations = campDb.getStations();
  const station = stations.find((s) => s.id === stationId);
  if (!station) {
    res.status(404).json({ error: 'Station not found.' });
    return;
  }
  const session = req.authSession!;
  if (session.role === 'doctor') {
    const doctorDepartment =
      session.department || stations.find((s) => s.id === session.stationId)?.department || null;
    if (!doctorDepartment || station.department !== doctorDepartment) {
      res.status(403).json({ error: 'Doctors can only update booths within their own department.' });
      return;
    }
  }
  const isOpen = typeof req.body?.isOpen === 'boolean' ? req.body.isOpen : station.isOpen;
  campDb.db.prepare('UPDATE stations SET is_open = ? WHERE id = ?').run(isOpen ? 1 : 0, stationId);
  const rebalanceMoves = applyRebalanceMoves();
  res.json({ ok: true, isOpen, rebalanceMoves });
});

// Serve static offline-first frontend files directly (zero external CDN dependencies)
app.get('/styles.css', (_req, res) => res.sendFile(path.join(frontendDir, 'styles.css')));
app.get('/shared.js', (_req, res) => res.sendFile(path.join(frontendDir, 'shared.js')));
app.get('/qrcode.js', (_req, res) => res.sendFile(path.join(frontendDir, 'qrcode.js')));
app.get(['/', '/index.html'], (_req, res) => res.sendFile(path.join(frontendDir, 'index.html')));
app.get(['/host', '/host.html'], (_req, res) => res.sendFile(path.join(frontendDir, 'host.html')));
app.get(['/doctor', '/doctor.html'], (_req, res) => res.sendFile(path.join(frontendDir, 'doctor.html')));
app.get(['/p', '/patient', '/patient.html'], (_req, res) => res.sendFile(path.join(frontendDir, 'patient.html')));

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, '0.0.0.0', () => {
  console.log(`CampQueue server running at http://0.0.0.0:${PORT}`);
});
