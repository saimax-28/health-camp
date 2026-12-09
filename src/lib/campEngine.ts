export type Department = 'vitals' | 'lab' | 'eye' | 'general' | 'pharmacy';
export type TokenStatus = 'waiting' | 'paging' | 'in_service' | 'completed';
export type SpeechLang = 'hi-IN' | 'kn-IN' | 'en-IN';
export type NodeType = 'entry' | 'checkpoint' | 'booth';
export type CongestionLevel = 'green' | 'amber' | 'red';

export const DEPARTMENT_LABELS: Record<Department, string> = {
  vitals: 'Vitals & Screening',
  lab: 'Blood & Diagnostic Lab',
  eye: 'Eye & Vision',
  general: 'General Medicine',
  pharmacy: 'Pharmacy',
};

export const DEPARTMENT_LABELS_HI: Record<Department, string> = {
  vitals: 'वाइटल्स और जांच',
  lab: 'ब्लड और डायग्नोस्टिक लैब',
  eye: 'नेत्र जांच',
  general: 'सामान्य चिकित्सा',
  pharmacy: 'फार्मेसी (दवाइयां)',
};

export const DEPARTMENT_LABELS_KN: Record<Department, string> = {
  vitals: 'ವೈಟಲ್ಸ್ ಮತ್ತು ತಪಾಸಣೆ',
  lab: 'ರಕ್ತ ಮತ್ತು ರೋಗನಿರ್ಣಯ ಪ್ರಯೋಗಾಲಯ',
  eye: 'ಕಣ್ಣಿನ ತಪಾಸಣೆ',
  general: 'ಸಾಮಾನ್ಯ ವೈದ್ಯಕೀಯ',
  pharmacy: 'ಔಷಧಾಲಯ (ಫಾರ್ಮಸಿ)',
};

export const STATUS_LABELS: Record<TokenStatus, string> = {
  waiting: 'Waiting in Queue',
  paging: 'Called / Proceed to Booth',
  in_service: 'In Consultation',
  completed: 'Visit Completed',
};

export interface MapNode {
  id: string;
  label: string;
  nodeType: NodeType;
  x: number;
  y: number;
  floorZoneColor: string;
  floorZoneShape: string;
  landmarkCue: string;
}

export interface MapEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  distanceMeters: number;
  corridorName: string;
  blocked: boolean;
}

export interface Station {
  id: string;
  name: string;
  department: Department;
  nodeId: string;
  avgServiceSec: number;
  isOpen: boolean;
  doctorName: string;
}

export interface Token {
  id: string;
  tokenNumber: string;
  patientName: string;
  age: number | null;
  phone: string | null;
  preferredLang: SpeechLang;
  buddyGroupId: string | null;
  requiredStations: Department[];
  completedStations: Department[];
  currentDepartment: Department | null;
  assignedStationId: string | null;
  status: TokenStatus;
  lastCheckpointNodeId: string;
  startedAt?: string | null;
  autoNotifiedNext: boolean;
  nextAlertSeq: number;
  createdAt: string;
  updatedAt: string;
}

export interface AStarRoute {
  pathIds: string[];
  distanceMeters: number;
  walkingSeconds: number;
  landmarkCues: string[];
}

export interface BoothMetrics {
  stationId: string;
  stationName: string;
  department: Department;
  nodeId: string;
  waitingCount: number;
  pagingCount: number;
  inServiceCount: number;
  activeCount: number;
  estimatedWaitSec: number;
  estimatedWaitMinutes: number;
  congestion: CongestionLevel;
  congestionLabel: string;
}

export interface CorridorWarning {
  id: string;
  boothAId: string;
  boothAName: string;
  boothBId: string;
  boothBName: string;
  corridorLabel: string;
  message: string;
}

export interface StationChoice {
  station: Station;
  estimatedWaitSec: number;
  walkingDistanceMeters: number;
  walkingPenaltySec: number;
  totalScoreSec: number;
  route: AStarRoute;
}

export interface RebalanceMove {
  tokenIds: string[];
  tokenNumbers: string[];
  buddyGroupId: string | null;
  department: Department;
  fromStationId: string;
  fromStationName: string;
  toStationId: string;
  toStationName: string;
  savedSeconds: number;
}

export interface PatientView {
  tokenId: string;
  tokenNumber: string;
  patientName: string;
  preferredLang: SpeechLang;
  buddyGroupId: string | null;
  buddyMembers: Array<{ tokenId: string; tokenNumber: string; patientName: string }>;
  queuePosition: number | null;
  queuePositionText: string;
  estimatedWaitSec: number;
  estimatedWaitMinutes: number;
  estimatedWaitText: string;
  walkSec: number;
  totalEtaMinutes: number;
  assignedDepartment: Department | null;
  assignedDepartmentLabel: string;
  status: TokenStatus;
  statusLabel: string;
  nextStationName: string;
  nextStationId: string | null;
  remainingStations: Array<{ department: Department; label: string }>;
  completedStations: Department[];
  requiredStations: Department[];
  floorZoneColor: string;
  floorZoneShape: string;
  lastCheckpointNodeId: string;
  lastCheckpointLabel: string;
  navigation: {
    fromNodeId: string;
    fromNodeLabel: string;
    toNodeId: string | null;
    toNodeLabel: string;
    pathIds: string[];
    distanceMeters: number;
    walkingSeconds: number;
    landmarkCues: string[];
  };
  autoNotifiedNext: boolean;
  nextAlertSeq: number;
  speechHi: string;
  speechKn: string;
  speechEn: string;
  updatedAt: string;
}

export const SCALE_SVG_UNITS_PER_METER = 12;

export function calculateEdgeMeters(a: MapNode, b: MapNode): number {
  const distUnits = Math.hypot(b.x - a.x, b.y - a.y);
  return Math.max(3, Math.round(distUnits / SCALE_SVG_UNITS_PER_METER));
}

function heuristicMeters(a: MapNode, b: MapNode): number {
  return Math.hypot(b.x - a.x, b.y - a.y) / SCALE_SVG_UNITS_PER_METER;
}

export function aStarPath(
  nodes: MapNode[],
  edges: MapEdge[],
  startId: string,
  goalId: string
): AStarRoute {
  const nodeMap = new Map<string, MapNode>();
  for (const n of nodes) nodeMap.set(n.id, n);

  const startNode = nodeMap.get(startId);
  const goalNode = nodeMap.get(goalId);
  if (!startNode || !goalNode) {
    return { pathIds: [], distanceMeters: 0, walkingSeconds: 0, landmarkCues: [] };
  }
  if (startId === goalId) {
    return {
      pathIds: [startId],
      distanceMeters: 0,
      walkingSeconds: 0,
      landmarkCues: startNode.landmarkCue ? [startNode.landmarkCue] : [],
    };
  }

  const adj = new Map<string, Array<{ to: string; weight: number }>>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    if (e.blocked) continue;
    if (!nodeMap.has(e.fromNodeId) || !nodeMap.has(e.toNodeId)) continue;
    adj.get(e.fromNodeId)!.push({ to: e.toNodeId, weight: e.distanceMeters });
    adj.get(e.toNodeId)!.push({ to: e.fromNodeId, weight: e.distanceMeters });
  }

  const openSet = new Set<string>([startId]);
  const cameFrom = new Map<string, string>();
  const gScore = new Map<string, number>();
  const fScore = new Map<string, number>();

  for (const n of nodes) {
    gScore.set(n.id, Infinity);
    fScore.set(n.id, Infinity);
  }
  gScore.set(startId, 0);
  fScore.set(startId, heuristicMeters(startNode, goalNode));

  while (openSet.size > 0) {
    let current = '';
    let lowestF = Infinity;
    for (const id of openSet) {
      const f = fScore.get(id) ?? Infinity;
      if (f < lowestF) {
        lowestF = f;
        current = id;
      }
    }

    if (!current || current === goalId) {
      if (current === goalId) {
        const pathIds: string[] = [current];
        let step = current;
        while (cameFrom.has(step)) {
          step = cameFrom.get(step)!;
          pathIds.unshift(step);
        }
        const distanceMeters = Math.round(gScore.get(goalId) ?? 0);
        const walkingSeconds = Math.round(distanceMeters / 1.1);
        const landmarkCues: string[] = [];
        for (const id of pathIds) {
          const n = nodeMap.get(id);
          if (n && n.landmarkCue && !landmarkCues.includes(n.landmarkCue)) {
            landmarkCues.push(n.landmarkCue);
          }
        }
        return { pathIds, distanceMeters, walkingSeconds, landmarkCues };
      }
      break;
    }

    openSet.delete(current);
    const neighbors = adj.get(current) ?? [];
    for (const edge of neighbors) {
      const tentativeG = (gScore.get(current) ?? Infinity) + edge.weight;
      if (tentativeG < (gScore.get(edge.to) ?? Infinity)) {
        cameFrom.set(edge.to, current);
        gScore.set(edge.to, tentativeG);
        const neighborNode = nodeMap.get(edge.to)!;
        fScore.set(edge.to, tentativeG + heuristicMeters(neighborNode, goalNode));
        openSet.add(edge.to);
      }
    }
  }

  // Fallback direct Euclidean distance if graph is disconnected
  const fallbackMeters = calculateEdgeMeters(startNode, goalNode);
  return {
    pathIds: [startId, goalId],
    distanceMeters: fallbackMeters,
    walkingSeconds: Math.round(fallbackMeters / 1.1),
    landmarkCues: [startNode.landmarkCue, goalNode.landmarkCue].filter(Boolean),
  };
}

export function calculateTokenWait(params: {
  status: TokenStatus;
  queueAheadCount: number;
  hasInService: boolean;
  avgServiceSec: number;
  distanceMeters?: number;
}): {
  estimatedWaitSec: number;
  estimatedWaitMinutes: number;
  estimatedWaitText: string;
  walkSec: number;
  totalEtaMinutes: number;
} {
  const { status, queueAheadCount, hasInService, avgServiceSec, distanceMeters = 0 } = params;
  const walkSecRaw = distanceMeters > 0 ? distanceMeters / 1.1 : 0;
  const walkSec = Math.round(walkSecRaw);

  if (status === 'paging') {
    return {
      estimatedWaitSec: 0,
      estimatedWaitMinutes: 0,
      estimatedWaitText: '0 min (Your Turn Now)',
      walkSec,
      totalEtaMinutes: walkSecRaw > 0 ? Math.ceil(walkSecRaw / 60) : 0,
    };
  }

  if (status === 'in_service' || status === 'completed') {
    return {
      estimatedWaitSec: 0,
      estimatedWaitMinutes: 0,
      estimatedWaitText: '0 min',
      walkSec: 0,
      totalEtaMinutes: 0,
    };
  }

  const k = Math.max(0, queueAheadCount);
  if (k === 0 && !hasInService) {
    return {
      estimatedWaitSec: 0,
      estimatedWaitMinutes: 0,
      estimatedWaitText: '0 min (Your Turn Now)',
      walkSec,
      totalEtaMinutes: walkSecRaw > 0 ? Math.ceil(walkSecRaw / 60) : 0,
    };
  }

  const remSec = hasInService ? Math.round(avgServiceSec * 0.5) : 0;
  const estimatedWaitSec = k * avgServiceSec + remSec;
  const estimatedWaitMinutes = Math.ceil(estimatedWaitSec / 60);

  return {
    estimatedWaitSec,
    estimatedWaitMinutes,
    estimatedWaitText: `${estimatedWaitMinutes} min`,
    walkSec,
    totalEtaMinutes: Math.ceil((estimatedWaitSec + walkSecRaw) / 60),
  };
}

export function calculateEmaServiceSec(
  oldAvgSec: number,
  startedAtIso: string | null | undefined,
  completedAtIso: string,
  alpha = 0.25
): { updated: boolean; actualSec: number | null; newAvgSec: number } {
  if (!startedAtIso) {
    return { updated: false, actualSec: null, newAvgSec: Math.round(oldAvgSec) };
  }
  const startMs = Date.parse(startedAtIso);
  const endMs = Date.parse(completedAtIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return { updated: false, actualSec: null, newAvgSec: Math.round(oldAvgSec) };
  }
  const rawSec = (endMs - startMs) / 1000;
  const actualSec = Math.max(15, Math.min(3600, Math.round(rawSec)));
  const newAvgSec = Math.max(
    15,
    Math.min(3600, Math.round(alpha * actualSec + (1 - alpha) * oldAvgSec))
  );
  return { updated: true, actualSec, newAvgSec };
}

export function classifyCongestion(estimatedWaitMinutes: number): {
  congestion: CongestionLevel;
  congestionLabel: string;
} {
  if (estimatedWaitMinutes < 10) {
    return { congestion: 'green', congestionLabel: 'Smooth (<10m)' };
  }
  if (estimatedWaitMinutes <= 25) {
    return { congestion: 'amber', congestionLabel: 'Moderate (10-25m)' };
  }
  return { congestion: 'red', congestionLabel: 'Congested (>25m)' };
}

export function computeBoothMetrics(station: Station, tokens: Token[]): BoothMetrics {
  const stationTokens = tokens.filter(
    (t) => t.assignedStationId === station.id && t.status !== 'completed'
  );
  const waitingCount = stationTokens.filter((t) => t.status === 'waiting').length;
  const pagingCount = stationTokens.filter((t) => t.status === 'paging').length;
  const inServiceCount = stationTokens.filter((t) => t.status === 'in_service').length;
  const activeCount = waitingCount + pagingCount + inServiceCount;

  const k = waitingCount + pagingCount;
  const remSec = inServiceCount > 0 ? Math.round(station.avgServiceSec * 0.5) : 0;
  const estimatedWaitSec = k * station.avgServiceSec + remSec;
  const estimatedWaitMinutes = Math.ceil(estimatedWaitSec / 60);
  const { congestion, congestionLabel } = classifyCongestion(estimatedWaitMinutes);

  return {
    stationId: station.id,
    stationName: station.name,
    department: station.department,
    nodeId: station.nodeId,
    waitingCount,
    pagingCount,
    inServiceCount,
    activeCount,
    estimatedWaitSec,
    estimatedWaitMinutes,
    congestion,
    congestionLabel,
  };
}

export function detectCorridorWarnings(
  stations: Station[],
  nodes: MapNode[],
  edges: MapEdge[],
  tokens: Token[]
): CorridorWarning[] {
  const metricsByStation = new Map<string, BoothMetrics>();
  const stationByNode = new Map<string, Station>();
  for (const st of stations) {
    metricsByStation.set(st.id, computeBoothMetrics(st, tokens));
    stationByNode.set(st.nodeId, st);
  }

  const nodeById = new Map<string, MapNode>();
  for (const n of nodes) nodeById.set(n.id, n);

  const adj = new Map<string, Array<{ to: string; corridorName: string }>>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    if (e.blocked) continue;
    adj.get(e.fromNodeId)?.push({ to: e.toNodeId, corridorName: e.corridorName });
    adj.get(e.toNodeId)?.push({ to: e.fromNodeId, corridorName: e.corridorName });
  }

  const warnings: CorridorWarning[] = [];
  const seenPairs = new Set<string>();

  for (const stA of stations) {
    const mA = metricsByStation.get(stA.id);
    if (!mA || mA.congestion !== 'red') continue;

    // Check 1-hop (direct booth-to-booth) and 2-hop (booth -> shared checkpoint -> booth)
    const firstHops = adj.get(stA.nodeId) ?? [];
    for (const h1 of firstHops) {
      const directStation = stationByNode.get(h1.to);
      if (directStation && directStation.id !== stA.id) {
        const mB = metricsByStation.get(directStation.id);
        if (mB && mB.congestion === 'red') {
          const pairKey = [stA.id, directStation.id].sort().join('::');
          if (!seenPairs.has(pairKey)) {
            seenPairs.add(pairKey);
            warnings.push({
              id: `warn_${pairKey}`,
              boothAId: stA.id,
              boothAName: stA.name,
              boothBId: directStation.id,
              boothBName: directStation.name,
              corridorLabel: h1.corridorName || 'Shared Corridor',
              message: `Corridor Congestion Warning: ${stA.name} (${mA.estimatedWaitMinutes}m) and ${directStation.name} (${mB.estimatedWaitMinutes}m) both exceed 25m wait along ${h1.corridorName || 'this corridor'}.`,
            });
          }
        }
      }

      const midNode = nodeById.get(h1.to);
      if (midNode && midNode.nodeType !== 'booth') {
        const secondHops = adj.get(midNode.id) ?? [];
        for (const h2 of secondHops) {
          const connectedStation = stationByNode.get(h2.to);
          if (connectedStation && connectedStation.id !== stA.id) {
            const mB = metricsByStation.get(connectedStation.id);
            if (mB && mB.congestion === 'red') {
              const pairKey = [stA.id, connectedStation.id].sort().join('::');
              if (!seenPairs.has(pairKey)) {
                seenPairs.add(pairKey);
                warnings.push({
                  id: `warn_${pairKey}`,
                  boothAId: stA.id,
                  boothAName: stA.name,
                  boothBId: connectedStation.id,
                  boothBName: connectedStation.name,
                  corridorLabel: midNode.label,
                  message: `Corridor Congestion Warning: ${stA.name} (${mA.estimatedWaitMinutes}m) and ${connectedStation.name} (${mB.estimatedWaitMinutes}m) both exceed 25m wait near ${midNode.label}.`,
                });
              }
            }
          }
        }
      }
    }
  }

  return warnings;
}

export function chooseBestStation(
  department: Department,
  currentNodeId: string,
  stations: Station[],
  nodes: MapNode[],
  edges: MapEdge[],
  tokens: Token[],
  excludeTokenIds: Set<string> = new Set()
): StationChoice | null {
  const candidates = stations.filter((s) => s.department === department && s.isOpen);
  if (candidates.length === 0) return null;

  const filteredTokens = excludeTokenIds.size > 0
    ? tokens.filter((t) => !excludeTokenIds.has(t.id))
    : tokens;

  let best: StationChoice | null = null;
  for (const station of candidates) {
    const metrics = computeBoothMetrics(station, filteredTokens);
    const route = aStarPath(nodes, edges, currentNodeId, station.nodeId);
    const walkingPenaltySec = Math.round(route.distanceMeters / 1.1);
    const totalScoreSec = metrics.estimatedWaitSec + walkingPenaltySec;

    if (!best || totalScoreSec < best.totalScoreSec) {
      best = {
        station,
        estimatedWaitSec: metrics.estimatedWaitSec,
        walkingDistanceMeters: route.distanceMeters,
        walkingPenaltySec,
        totalScoreSec,
        route,
      };
    }
  }

  return best;
}

const REBALANCE_MIN_SAVINGS_SEC = 180; // >= 3 minutes savings

export function rebalanceWaitingTokens(
  stations: Station[],
  nodes: MapNode[],
  edges: MapEdge[],
  tokens: Token[]
): RebalanceMove[] {
  const stationById = new Map<string, Station>();
  for (const s of stations) stationById.set(s.id, s);

  // Clone token assignments locally so sequential moves reflect updated queue loads
  const workingTokens = tokens.map((t) => ({ ...t }));
  const moves: RebalanceMove[] = [];
  const processedUnits = new Set<string>();

  // Process newest waiting tokens first (back of line moves cleanly without jumping ahead of early arrivals)
  const waitingTokens = workingTokens
    .filter((t) => t.status === 'waiting' && t.assignedStationId && t.currentDepartment)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  for (const token of waitingTokens) {
    const unitKey = token.buddyGroupId ? `group:${token.buddyGroupId}` : `token:${token.id}`;
    if (processedUnits.has(unitKey)) continue;
    processedUnits.add(unitKey);

    const groupMembers = token.buddyGroupId
      ? workingTokens.filter(
          (m) =>
            m.buddyGroupId === token.buddyGroupId &&
            m.status === 'waiting' &&
            m.currentDepartment === token.currentDepartment &&
            m.assignedStationId === token.assignedStationId
        )
      : [token];

    if (groupMembers.length === 0) continue;

    const currentStation = stationById.get(token.assignedStationId!);
    if (!currentStation || !token.currentDepartment) continue;

    const memberIds = new Set(groupMembers.map((m) => m.id));
    const currentMetrics = computeBoothMetrics(
      currentStation,
      workingTokens.filter((t) => !memberIds.has(t.id))
    );
    const currentRoute = aStarPath(
      nodes,
      edges,
      token.lastCheckpointNodeId,
      currentStation.nodeId
    );
    const currentScoreSec =
      currentMetrics.estimatedWaitSec + Math.round(currentRoute.distanceMeters / 1.1);

    const bestChoice = chooseBestStation(
      token.currentDepartment,
      token.lastCheckpointNodeId,
      stations,
      nodes,
      edges,
      workingTokens,
      memberIds
    );

    if (
      bestChoice &&
      bestChoice.station.id !== currentStation.id &&
      currentScoreSec - bestChoice.totalScoreSec >= REBALANCE_MIN_SAVINGS_SEC
    ) {
      for (const m of groupMembers) {
        m.assignedStationId = bestChoice.station.id;
      }
      moves.push({
        tokenIds: groupMembers.map((m) => m.id),
        tokenNumbers: groupMembers.map((m) => m.tokenNumber),
        buddyGroupId: token.buddyGroupId,
        department: token.currentDepartment,
        fromStationId: currentStation.id,
        fromStationName: currentStation.name,
        toStationId: bestChoice.station.id,
        toStationName: bestChoice.station.name,
        savedSeconds: currentScoreSec - bestChoice.totalScoreSec,
      });
    }
  }

  return moves;
}

export function buildSpeechMessages(params: {
  tokenNumber: string;
  stationName: string;
  department: Department | null;
  status: TokenStatus;
  queuePosition: number | null;
  estimatedWaitMinutes: number;
}): { speechHi: string; speechKn: string; speechEn: string } {
  const { tokenNumber, stationName, department, status, queuePosition, estimatedWaitMinutes } = params;
  const deptHi = department ? DEPARTMENT_LABELS_HI[department] : '';
  const deptKn = department ? DEPARTMENT_LABELS_KN[department] : '';
  const deptEn = department ? DEPARTMENT_LABELS[department] : '';

  if (status === 'completed') {
    return {
      speechHi: `टोकन नंबर ${tokenNumber}। आपकी स्वास्थ्य जांच पूरी हो गई है। धन्यवाद।`,
      speechKn: `ಟೋಕನ್ ಸಂಖ್ಯೆ ${tokenNumber}. ನಿಮ್ಮ ಆರೋಗ್ಯ ತಪಾಸಣೆ ಪೂರ್ಣಗೊಂಡಿದೆ. ಧನ್ಯವಾದಗಳು.`,
      speechEn: `Token number ${tokenNumber}. All your health checkups are completed. Thank you.`,
    };
  }

  if (status === 'paging') {
    return {
      speechHi: `ध्यान दें। टोकन नंबर ${tokenNumber}, कृपया अभी ${stationName}, ${deptHi} पर जाएं। अब आपकी बारी है।`,
      speechKn: `ಗಮನಿಸಿ. ಟೋಕನ್ ಸಂಖ್ಯೆ ${tokenNumber}, ದಯವಿಟ್ಟು ತಕ್ಷಣ ${stationName}, ${deptKn} ಗೆ ಬನ್ನಿ. ಈಗ ನಿಮ್ಮ ಸರದಿ.`,
      speechEn: `Attention. Token number ${tokenNumber}, please proceed immediately to ${stationName}, ${deptEn}. It is your turn now.`,
    };
  }

  if (status === 'in_service') {
    return {
      speechHi: `टोकन नंबर ${tokenNumber}, आपकी जांच ${stationName} में चल रही है।`,
      speechKn: `ಟೋಕನ್ ಸಂಖ್ಯೆ ${tokenNumber}, ನಿಮ್ಮ ತಪಾಸಣೆ ${stationName} ನಲ್ಲಿ ನಡೆಯುತ್ತಿದೆ.`,
      speechEn: `Token number ${tokenNumber}, your consultation is currently in progress at ${stationName}.`,
    };
  }

  const posTextHi =
    queuePosition === 1
      ? 'आप लाइन में पहले नंबर पर हैं'
      : `आप लाइन में नंबर ${queuePosition ?? 1} पर हैं`;
  const posTextKn =
    queuePosition === 1
      ? 'ನೀವು ಸರದಿಯಲ್ಲಿ ಮೊದಲ ಸ್ಥಾನದಲ್ಲಿದ್ದೀರಿ'
      : `ನೀವು ಸರದಿಯಲ್ಲಿ ${queuePosition ?? 1} ನೇ ಸ್ಥಾನದಲ್ಲಿದ್ದೀರಿ`;
  const posTextEn =
    queuePosition === 1
      ? 'You are number 1 in the queue'
      : `You are number ${queuePosition ?? 1} in the queue`;

  return {
    speechHi: `टोकन नंबर ${tokenNumber}। ${posTextHi}। आपका अगला बूथ ${stationName}, ${deptHi} है। अनुमानित प्रतीक्षा समय ${estimatedWaitMinutes} मिनट है।`,
    speechKn: `ಟೋಕನ್ ಸಂಖ್ಯೆ ${tokenNumber}. ${posTextKn}. ನಿಮ್ಮ ಮುಂದಿನ ಬೂತ್ ${stationName}, ${deptKn}. ಅಂದಾಜು ಕಾಯುವ ಸಮಯ ${estimatedWaitMinutes} ನಿಮಿಷಗಳು.`,
    speechEn: `Token number ${tokenNumber}. ${posTextEn}. Your next booth is ${stationName}, ${deptEn}. Estimated waiting time is ${estimatedWaitMinutes} minutes.`,
  };
}

export function buildPatientView(
  token: Token,
  allTokens: Token[],
  stations: Station[],
  nodes: MapNode[],
  edges: MapEdge[]
): PatientView {
  const stationById = new Map<string, Station>();
  for (const s of stations) stationById.set(s.id, s);

  const nodeById = new Map<string, MapNode>();
  for (const n of nodes) nodeById.set(n.id, n);

  const assignedStation = token.assignedStationId
    ? stationById.get(token.assignedStationId) ?? null
    : null;
  const boothNode = assignedStation ? nodeById.get(assignedStation.nodeId) ?? null : null;
  const fromNode = nodeById.get(token.lastCheckpointNodeId) ?? nodes[0];

  const route =
    fromNode && boothNode && token.status !== 'completed'
      ? aStarPath(nodes, edges, fromNode.id, boothNode.id)
      : { pathIds: fromNode ? [fromNode.id] : [], distanceMeters: 0, walkingSeconds: 0, landmarkCues: [] };

  let queuePosition: number | null = null;
  let queuePositionText = 'Visit Completed';
  let queueAheadCount = 0;
  let hasInService = false;

  if (token.status !== 'completed' && assignedStation) {
    const boothQueue = allTokens
      .filter((t) => t.assignedStationId === assignedStation.id && t.status !== 'completed')
      .sort((a, b) => {
        const order = { in_service: 0, paging: 1, waiting: 2, completed: 3 };
        const diff = order[a.status] - order[b.status];
        if (diff !== 0) return diff;
        return a.createdAt.localeCompare(b.createdAt);
      });

    hasInService = boothQueue.some((t) => t.status === 'in_service');

    if (token.status === 'in_service') {
      queuePosition = 0;
      queuePositionText = 'In Consultation Now';
    } else if (token.status === 'paging') {
      queuePosition = 1;
      queuePositionText = 'Your Turn Now';
    } else {
      const waitingAndPaging = boothQueue.filter(
        (t) => t.status === 'paging' || t.status === 'waiting'
      );
      const idx = waitingAndPaging.findIndex((t) => t.id === token.id);
      const k = idx >= 0 ? idx : waitingAndPaging.length;
      const rank = k + 1;
      queueAheadCount = k;
      queuePosition = rank;
      queuePositionText = rank === 1 ? '#1 Next Up' : `#${rank} in line`;
    }
  }

  const waitCalc = calculateTokenWait({
    status: token.status,
    queueAheadCount,
    hasInService,
    avgServiceSec: assignedStation?.avgServiceSec ?? 0,
    distanceMeters: route.distanceMeters,
  });

  const remainingDepartments = token.requiredStations.filter(
    (d) => !token.completedStations.includes(d)
  );
  const remainingStations = remainingDepartments.map((d) => ({
    department: d,
    label: DEPARTMENT_LABELS[d],
  }));

  const buddyMembers = token.buddyGroupId
    ? allTokens
        .filter((t) => t.buddyGroupId === token.buddyGroupId && t.id !== token.id)
        .map((t) => ({
          tokenId: t.id,
          tokenNumber: t.tokenNumber,
          patientName: t.patientName,
        }))
    : [];

  const assignedDepartmentLabel = token.currentDepartment
    ? DEPARTMENT_LABELS[token.currentDepartment]
    : 'All Stations Completed';
  const nextStationName = assignedStation ? assignedStation.name : 'Exit / Camp Complete';

  const { speechHi, speechKn, speechEn } = buildSpeechMessages({
    tokenNumber: token.tokenNumber,
    stationName: nextStationName,
    department: token.currentDepartment,
    status: token.status,
    queuePosition,
    estimatedWaitMinutes: waitCalc.estimatedWaitMinutes,
  });

  return {
    tokenId: token.id,
    tokenNumber: token.tokenNumber,
    patientName: token.patientName,
    preferredLang: token.preferredLang,
    buddyGroupId: token.buddyGroupId,
    buddyMembers,
    queuePosition,
    queuePositionText,
    estimatedWaitSec: waitCalc.estimatedWaitSec,
    estimatedWaitMinutes: waitCalc.estimatedWaitMinutes,
    estimatedWaitText: waitCalc.estimatedWaitText,
    walkSec: waitCalc.walkSec,
    totalEtaMinutes: waitCalc.totalEtaMinutes,
    assignedDepartment: token.currentDepartment,
    assignedDepartmentLabel,
    status: token.status,
    statusLabel: STATUS_LABELS[token.status],
    nextStationName,
    nextStationId: assignedStation ? assignedStation.id : null,
    remainingStations,
    completedStations: token.completedStations,
    requiredStations: token.requiredStations,
    floorZoneColor: boothNode?.floorZoneColor ?? '#0D9488',
    floorZoneShape: boothNode?.floorZoneShape ?? 'Circle',
    lastCheckpointNodeId: fromNode?.id ?? '',
    lastCheckpointLabel: fromNode?.label ?? 'Camp Entry',
    navigation: {
      fromNodeId: fromNode?.id ?? '',
      fromNodeLabel: fromNode?.label ?? 'Camp Entry',
      toNodeId: boothNode?.id ?? null,
      toNodeLabel: boothNode?.label ?? 'Exit',
      pathIds: route.pathIds,
      distanceMeters: route.distanceMeters,
      walkingSeconds: route.walkingSeconds,
      landmarkCues: route.landmarkCues,
    },
    autoNotifiedNext: token.autoNotifiedNext,
    nextAlertSeq: token.nextAlertSeq,
    speechHi,
    speechKn,
    speechEn,
    updatedAt: token.updatedAt,
  };
}
