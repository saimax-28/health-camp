import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aStarPath,
  buildPatientView,
  calculateEmaServiceSec,
  calculateTokenWait,
  chooseBestStation,
  computeBoothMetrics,
  detectCorridorWarnings,
  rebalanceWaitingTokens,
  type MapEdge,
  type MapNode,
  type Station,
  type Token,
} from './campEngine';

const TEST_NODES: MapNode[] = [
  {
    id: 'entry',
    label: 'Main Entry',
    nodeType: 'entry',
    x: 100,
    y: 200,
    floorZoneColor: '#0D9488',
    floorZoneShape: 'Circle',
    landmarkCue: 'Main Registration Tent',
  },
  {
    id: 'cp1',
    label: 'Center Corridor',
    nodeType: 'checkpoint',
    x: 340,
    y: 200,
    floorZoneColor: '#0284C7',
    floorZoneShape: 'Square',
    landmarkCue: 'Drinking Water Station',
  },
  {
    id: 'b_vit_1',
    label: 'Vitals Booth 1',
    nodeType: 'booth',
    x: 340,
    y: 80,
    floorZoneColor: '#0D9488',
    floorZoneShape: 'Triangle',
    landmarkCue: 'Teal Triangle Tape',
  },
  {
    id: 'b_vit_2',
    label: 'Vitals Booth 2',
    nodeType: 'booth',
    x: 580,
    y: 80,
    floorZoneColor: '#0D9488',
    floorZoneShape: 'Diamond',
    landmarkCue: 'Teal Diamond Tape',
  },
  {
    id: 'b_gen_1',
    label: 'General Booth 1',
    nodeType: 'booth',
    x: 580,
    y: 320,
    floorZoneColor: '#2563EB',
    floorZoneShape: 'Star',
    landmarkCue: 'Blue Star Tape',
  },
];

const TEST_EDGES: MapEdge[] = [
  { id: 'e1', fromNodeId: 'entry', toNodeId: 'cp1', distanceMeters: 20, corridorName: 'Main Spine', blocked: false },
  { id: 'e2', fromNodeId: 'cp1', toNodeId: 'b_vit_1', distanceMeters: 10, corridorName: 'North Wing', blocked: false },
  { id: 'e3', fromNodeId: 'cp1', toNodeId: 'b_vit_2', distanceMeters: 22, corridorName: 'East Wing', blocked: false },
  { id: 'e4', fromNodeId: 'cp1', toNodeId: 'b_gen_1', distanceMeters: 22, corridorName: 'South Wing', blocked: false },
];

const TEST_STATIONS: Station[] = [
  { id: 'st_vit_1', name: 'Vitals Booth 1', department: 'vitals', nodeId: 'b_vit_1', avgServiceSec: 240, isOpen: true, doctorName: 'Dr. Kavita' },
  { id: 'st_vit_2', name: 'Vitals Booth 2', department: 'vitals', nodeId: 'b_vit_2', avgServiceSec: 240, isOpen: true, doctorName: 'Dr. Suresh' },
  { id: 'st_gen_1', name: 'General Booth 1', department: 'general', nodeId: 'b_gen_1', avgServiceSec: 360, isOpen: true, doctorName: 'Dr. Anand' },
];

function makeToken(id: string, num: string, stationId: string, status: Token['status'], createdOffsetSec: number, buddyGroupId: string | null = null): Token {
  const ts = new Date(Date.UTC(2026, 11, 9, 9, 0, createdOffsetSec)).toISOString();
  return {
    id,
    tokenNumber: num,
    patientName: `Patient ${num}`,
    age: 40,
    phone: null,
    preferredLang: 'kn-IN',
    buddyGroupId,
    requiredStations: ['vitals', 'general'],
    completedStations: [],
    currentDepartment: 'vitals',
    assignedStationId: stationId,
    status,
    lastCheckpointNodeId: 'entry',
    autoNotifiedNext: status === 'paging',
    nextAlertSeq: status === 'paging' ? 1 : 0,
    createdAt: ts,
    updatedAt: ts,
  };
}

test('aStarPath computes shortest walkable route and landmark cues', () => {
  const route = aStarPath(TEST_NODES, TEST_EDGES, 'entry', 'b_vit_1');
  assert.deepEqual(route.pathIds, ['entry', 'cp1', 'b_vit_1']);
  assert.equal(route.distanceMeters, 30);
  assert.ok(route.landmarkCues.includes('Drinking Water Station'));
  assert.ok(route.landmarkCues.includes('Teal Triangle Tape'));
});

test('chooseBestStation balances queue wait time and walking distance', () => {
  const tokens: Token[] = [
    makeToken('t1', 'C-101', 'st_vit_1', 'waiting', 1),
    makeToken('t2', 'C-102', 'st_vit_1', 'waiting', 2),
    makeToken('t3', 'C-103', 'st_vit_1', 'waiting', 3),
  ];
  const best = chooseBestStation('vitals', 'entry', TEST_STATIONS, TEST_NODES, TEST_EDGES, tokens);
  assert.ok(best);
  // st_vit_1 has 720s wait + 45s walk; st_vit_2 has 0s wait + 63s walk
  assert.equal(best.station.id, 'st_vit_2');
});

test('rebalanceWaitingTokens moves tail token only when savings >= 180s and keeps buddy groups intact', () => {
  const tokens: Token[] = [
    makeToken('t1', 'C-101', 'st_vit_1', 'in_service', 1),
    makeToken('t2', 'C-102', 'st_vit_1', 'waiting', 2),
    makeToken('t3', 'C-103', 'st_vit_1', 'waiting', 3, 'FAM-A'),
    makeToken('t4', 'C-104', 'st_vit_1', 'waiting', 4, 'FAM-A'),
  ];
  const moves = rebalanceWaitingTokens(TEST_STATIONS, TEST_NODES, TEST_EDGES, tokens);
  assert.ok(moves.length >= 1);
  const famMove = moves.find((m) => m.buddyGroupId === 'FAM-A');
  assert.ok(famMove);
  assert.deepEqual(famMove.tokenIds.sort(), ['t3', 't4']);
  assert.equal(famMove.toStationId, 'st_vit_2');
  assert.ok(famMove.savedSeconds >= 180);
});

test('detectCorridorWarnings flags two connected red booths (>25m wait)', () => {
  const tokens: Token[] = [];
  // 7 waiting patients at st_vit_1 (28m) and 5 waiting at st_gen_1 (30m)
  for (let i = 1; i <= 7; i++) {
    tokens.push(makeToken(`v${i}`, `C-20${i}`, 'st_vit_1', 'waiting', i));
  }
  for (let i = 1; i <= 5; i++) {
    const t = makeToken(`g${i}`, `C-30${i}`, 'st_gen_1', 'waiting', 20 + i);
    t.currentDepartment = 'general';
    tokens.push(t);
  }
  const m1 = computeBoothMetrics(TEST_STATIONS[0], tokens);
  const m3 = computeBoothMetrics(TEST_STATIONS[2], tokens);
  assert.equal(m1.congestion, 'red');
  assert.equal(m3.congestion, 'red');

  const warnings = detectCorridorWarnings(TEST_STATIONS, TEST_NODES, TEST_EDGES, tokens);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].message.includes('Vitals Booth 1'));
  assert.ok(warnings[0].message.includes('General Booth 1'));
});

test('buildPatientView outputs all 7 required fields and trilingual Hindi/Kannada/English scripts', () => {
  const t1 = makeToken('t1', 'C-101', 'st_vit_1', 'paging', 1);
  const t2 = makeToken('t2', 'C-102', 'st_vit_1', 'waiting', 2);
  const view = buildPatientView(t1, [t1, t2], TEST_STATIONS, TEST_NODES, TEST_EDGES);

  assert.equal(view.tokenNumber, 'C-101');
  assert.equal(view.queuePosition, 1);
  assert.equal(view.queuePositionText, 'Your Turn Now');
  assert.equal(view.estimatedWaitMinutes, 0);
  assert.equal(view.assignedDepartmentLabel, 'Vitals & Screening');
  assert.equal(view.statusLabel, 'Called / Proceed to Booth');
  assert.equal(view.nextStationName, 'Vitals Booth 1');
  assert.equal(view.navigation.distanceMeters, 30);
  assert.equal(view.navigation.walkingSeconds, 27);
  assert.equal(view.estimatedWaitText, '0 min (Your Turn Now)');
  assert.ok(view.speechHi.includes('C-101'));
  assert.ok(view.speechKn.includes('C-101'));
  assert.ok(view.speechEn.includes('C-101'));
  assert.ok(view.speechEn.includes('Vitals Booth 1'));
});

test('calculateTokenWait follows k * avg_service_sec + rem_sec, ceil minutes, 0 min for paging/empty front, and 1.1 m/s walk ETA', () => {
  // Waiting with k = 0 and no active in_service => 0 min (Your Turn Now)
  const frontFree = calculateTokenWait({
    status: 'waiting',
    queueAheadCount: 0,
    hasInService: false,
    avgServiceSec: 240,
    distanceMeters: 22,
  });
  assert.equal(frontFree.estimatedWaitSec, 0);
  assert.equal(frontFree.estimatedWaitMinutes, 0);
  assert.equal(frontFree.estimatedWaitText, '0 min (Your Turn Now)');
  assert.equal(frontFree.walkSec, 20);
  assert.equal(frontFree.totalEtaMinutes, 1);

  // Waiting with k = 0 and 1 token in_service => rem_sec = 0.5 * 250 = 125s => ceil(125/60) = 3 min
  const frontBusy = calculateTokenWait({
    status: 'waiting',
    queueAheadCount: 0,
    hasInService: true,
    avgServiceSec: 250,
    distanceMeters: 33,
  });
  assert.equal(frontBusy.estimatedWaitSec, 125);
  assert.equal(frontBusy.estimatedWaitMinutes, 3);
  assert.equal(frontBusy.estimatedWaitText, '3 min');
  assert.equal(frontBusy.walkSec, 30);
  assert.equal(frontBusy.totalEtaMinutes, 3); // ceil((125 + 30) / 60) = 3

  // Waiting with k = 2 and active in_service => (2 * 240) + 120 = 600s => 10 min
  const thirdInLine = calculateTokenWait({
    status: 'waiting',
    queueAheadCount: 2,
    hasInService: true,
    avgServiceSec: 240,
    distanceMeters: 44,
  });
  assert.equal(thirdInLine.estimatedWaitSec, 600);
  assert.equal(thirdInLine.estimatedWaitMinutes, 10);
  assert.equal(thirdInLine.walkSec, 40);
  assert.equal(thirdInLine.totalEtaMinutes, 11); // ceil(640 / 60) = 11

  // Paging token => always 0 min (Your Turn Now)
  const paged = calculateTokenWait({
    status: 'paging',
    queueAheadCount: 0,
    hasInService: false,
    avgServiceSec: 240,
    distanceMeters: 11,
  });
  assert.equal(paged.estimatedWaitSec, 0);
  assert.equal(paged.estimatedWaitText, '0 min (Your Turn Now)');
  assert.equal(paged.walkSec, 10);
  assert.equal(paged.totalEtaMinutes, 1);
});

test('calculateEmaServiceSec applies alpha=0.25 with [15, 3600] clamping', () => {
  // old_avg = 240, actual = 360s -> 0.25 * 360 + 0.75 * 240 = 90 + 180 = 270
  const normal = calculateEmaServiceSec(
    240,
    '2026-12-09T10:00:00.000Z',
    '2026-12-09T10:06:00.000Z',
    0.25
  );
  assert.equal(normal.updated, true);
  assert.equal(normal.actualSec, 360);
  assert.equal(normal.newAvgSec, 270);

  // Instant 2s click clamps actualSec to 15s -> 0.25 * 15 + 0.75 * 240 = 183.75 -> 184
  const instant = calculateEmaServiceSec(
    240,
    '2026-12-09T10:00:00.000Z',
    '2026-12-09T10:00:02.000Z',
    0.25
  );
  assert.equal(instant.actualSec, 15);
  assert.equal(instant.newAvgSec, 184);

  // Idle 3h gap clamps actualSec to 3600s -> 0.25 * 3600 + 0.75 * 240 = 900 + 180 = 1080
  const idle = calculateEmaServiceSec(
    240,
    '2026-12-09T10:00:00.000Z',
    '2026-12-09T13:00:00.000Z',
    0.25
  );
  assert.equal(idle.actualSec, 3600);
  assert.equal(idle.newAvgSec, 1080);

  // Missing startedAt skips update safely
  const missing = calculateEmaServiceSec(240, null, '2026-12-09T10:05:00.000Z', 0.25);
  assert.equal(missing.updated, false);
  assert.equal(missing.newAvgSec, 240);
});
