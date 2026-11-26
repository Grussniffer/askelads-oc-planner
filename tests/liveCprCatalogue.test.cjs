const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(join(__dirname, '../oc-planner-recommendations.user.js'), 'utf8');
const between = (start, end) => source.slice(source.indexOf('\tconst ' + start), source.indexOf('\tconst ' + end));
const { buildLiveCprCatalogue, getLiveCprSlot, findCprEligibility } = runInNewContext(
  between('normalizeText =', 'ROLE_TITLE_SELECTOR =') + between('getSlotCprBand =', 'getProfileMemberIdentity =') +
  '\n({buildLiveCprCatalogue, getLiveCprSlot, findCprEligibility});'
);

const crime = {
  name: 'Guardian Ángels', difficulty: 5, slots: [
    { position: 'Muscle #1', role: 'Muscle', roleImpactLabel: 'low' },
    { position: 'Muscle #2', role: 'Muscle', roleImpactLabel: 'high' },
    { position: 'Lookout', roleImpactLabel: 'medium' },
    { position: 'Driver', minimumRecommendedCpr: 0, maximumRecommendedCpr: 0 },
    { position: 'Hacker' }
  ]
};
const planner = {
  catalogue: [crime], crimes: [], members: [
    { memberId: 1, crimes: { 'Guardian Angels': { 'Muscle1': 40, 'Muscle 2': 75, Driver: 0, Hacker: 70 } } },
    { memberId: 2, name: 'Other member', crimes: { 'Guardian Angels': { Lookout: 96 } } }
  ]
};
const rules = { low: { 5: { min: 40, max: 60 } }, high: { 5: { min: 80, max: 100 } }, medium: { 5: { min: 50, max: 99 } } };
const personal = (input = planner) => JSON.parse(JSON.stringify({ liveCprCatalogue: buildLiveCprCatalogue(input, 1, rules) }));
const check = (payload, position, overrides) => getLiveCprSlot(payload,
  { crimeId: 9002, crimeName: 'Guardian Angels', difficulty: 5, position, ...overrides });

test('a never-spawned saved OC immediately uses this member’s CPR and each numbered position’s own range', () => {
  const payload = personal();
  const first = check(payload, 'Muscle 1', { cpr: 99 });
  assert.equal(first.status, 'eligible');
  assert.equal(first.slot.cpr, 40);
  assert.equal(first.slot.crimeId, 9002);
  assert.equal(first.slot.cprBand, '40-60% CPR');
  assert.equal(check(payload, 'Muscle #2', { cpr: 90 }).slot.reason, 'CPR 75% · needs 80%+');
  assert.equal(check(payload, 'Driver', { cpr: 80 }).slot.cprBand, '0% CPR');
  assert.equal(check(payload, 'Hacker').status, 'missingLimits');
  assert.equal(check(payload, 'Lookout').status, 'missingCpr');
  assert.equal(check(payload, 'Lookout', { cpr: 99 }).status, 'eligible');
  assert.doesNotMatch(JSON.stringify(payload), /Other member|96/);
});

test('unknown positions, conflicting tiers, explicit invalid CPR and malformed limits cannot create matches', () => {
  const badProfile = { memberId: 1, crimes: { 'Guardian Angels': { 'Muscle #1': null, Muscle: 55 } } };
  const payload = personal({ ...planner, members: [badProfile] });
  assert.equal(check(payload, 'Muscle #1', { cpr: 50 }).status, 'missingCpr');
  assert.equal(check(payload, 'Muscle', { cpr: 50 }).status, 'missingLimits');
  assert.equal(check(payload, 'Muscle #1', { difficulty: 3 }).status, 'missingLimits');
  assert.equal(check(payload, 'toString', { cpr: 50 }).status, 'missingLimits');
  assert.equal(check(payload, 'Muscle #1', { crimeName: 'Other OC' }).status, 'missingLimits');
  const ambiguous = personal({ ...planner, crimes: [{ ...crime, difficulty: 4 }] });
  assert.equal(check(ambiguous, 'Driver').status, 'missingLimits');
  payload.liveCprCatalogue['guardian angels'].roles.driver.band = { min: 0, max: null };
  assert.equal(check(payload, 'Driver', { cpr: 0 }).status, 'missingLimits');
});

test('saved instances supplement partial or older catalogues and keep unknown slots identifiable', () => {
  const live = { ...crime, name: 'Guardian Angels', id: 9001, status: 'recruiting' };
  for (const catalogue of [[], [{ ...crime, slots: [{ position: 'Driver' }] }]]) {
    const input = { ...planner, catalogue, crimes: [live] };
    assert.equal(check(personal(input), 'Driver').status, 'eligible');
    const snapshot = findCprEligibility(input, 1, rules);
    assert.deepEqual(Array.from(snapshot.missingSlots, slot => [slot.crimeId, slot.position, slot.status]),
      [[9001, 'Lookout', 'missingCpr'], [9001, 'Hacker', 'missingLimits']]);
    assert.equal(snapshot.openSlotCount, 5);
  }
});

test('upgrading keeps existing guidance and requests the catalogue on the next ordinary check only', () => {
  const cached = { memberId: 1, factionId: '41309', snapshotRevision: 'same', checkedAt: 300,
    payload: { memberId: 1, recommendationMode: 'cpr', cprMemberStatus: 'ready', cprOpenSlotCount: 19 } };
  const state = {};
  let cleared = false;
  const hydrate = runInNewContext(between('hydrateCachedMemberPayload =', 'clearCachedMemberPayload =') +
    '\nhydrateCachedMemberPayload;', {
    state, getCachedMemberPayload: () => cached, getPlannerFactionId: profile => profile.factionId,
    clearCachedMemberPayload: () => { cleared = true; }
  });
  const profile = { player_id: 1, factionId: '41309' };
  assert.equal(hydrate('key', profile), true);
  assert.equal(state.lastPayload.cprOpenSlotCount, 19);
  assert.equal(state.lastCheckedAt, 300);
  assert.equal(state.snapshotRevision, '');
  cached.payload.liveCprCatalogue = personal().liveCprCatalogue;
  assert.equal(hydrate('key', profile), true);
  assert.equal(state.snapshotRevision, 'same');
  assert.equal(hydrate('key', { ...profile, player_id: 2 }), false);
  assert.equal(hydrate('key', { ...profile, factionId: '99' }), false);
  assert.equal(cleared, true);
});
