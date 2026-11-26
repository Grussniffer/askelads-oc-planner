const assert = require('node:assert/strict');
const { test } = require('node:test');
const { panel, crime, fixture, open, nativeCrime, nativeRole, expectCrimeOrder } = require('./torn-page.cjs');

const existing = 'Snow Blind';
const spawned = 'Smoke and Wing Mirrors';
const rules = {
  'Hustler #1': { position: 'Hustler #1', role: 'Hustler', minimumRecommendedCpr: 0, maximumRecommendedCpr: 70 },
  'Hustler #2': { position: 'Hustler #2', role: 'Hustler', minimumRecommendedCpr: 70, maximumRecommendedCpr: 90 },
};
const closedRule = { position: 'Driver', role: 'Driver', minimumRecommendedCpr: 80, maximumRecommendedCpr: 90 };

function card(id, name, roles) {
  return nativeCrime(id, roles).replace('<article ', '<article data-tier="3" ').replace('Test OC', name);
}
function newCard(roles = [nativeRole('Hustler #1', 65), nativeRole('Hustler #2', 65)]) {
  return card(202, spawned, roles);
}
function baseSnapshot() {
  return {
    revision: 'unchanged', recommendationPolicy: { mode: 'cpr' },
    planner: {
      id: 'before-spawn', generatedAt: '2026-11-26T14:51:15.246Z', snapshotKind: 'cpr',
      members: [{ memberId: 123, memberName: 'Test member', crimes: {
        [existing]: { Driver: 60 }, [spawned]: { 'Hustler #1': 65, 'Hustler #2': 65 },
      } }],
      crimes: [{ id: 101, name: existing, difficulty: 3, status: 'Recruiting', openSlots: 1, slots: [closedRule] }],
      catalogue: [{ name: spawned, difficulty: 3, slots: Object.values(rules) }],
    },
  };
}
async function load(t, plannerSnapshot = baseSnapshot()) {
  const page = await open(t, {
    saved: true, cpr: true, plannerSnapshot,
    html: fixture.replace(crime, card(101, existing, [nativeRole('Driver', 60)])),
  });
  await page.waitForFunction(() => testReadMemberPayload()?.payload?.plannerRunId === 'before-spawn');
  await page.locator('[data-oc-id="101"] .ocp-cpr-reason').waitFor({ state: 'attached', timeout: 5000 });
  await page.waitForFunction(() => testRequests.some(req => req.path.endsWith('/script-access')));
  return page;
}
async function insert(page, html) {
  await page.locator('#faction-crimes-root').evaluate((root, html) => root.insertAdjacentHTML('beforeend', html), html);
}
const role = (page, position) => page.locator(`[data-oc-id="202"] [data-fixture-role="${position}"]`);
async function expectPanelCount(page, count) {
  await page.waitForFunction(({ panel, count }) => {
    const text = document.querySelector(panel)?.textContent || '';
    return text.includes(`${count} CPR role`) || text.includes(`${count} open eligible`);
  }, { panel, count }, { timeout: 5000 });
}

test('only genuine visible recruiting openings count, including when Torn disables Join for the viewer', async t => {
  const page = await load(t);
  const requests = await page.evaluate(() => testRequests.slice());
  const eligible = nativeRole('Hustler #1', 65);
  await insert(page, card(201, spawned, [eligible]).replace('<article ', '<article hidden ') +
    card(203, spawned, [eligible]).replace('<article ', '<article data-oc-status="Completed" ') +
    card(204, spawned, [eligible, eligible]) +
    card(205, spawned, [nativeRole('Hustler #1', 65, { disabled: true })]));
  const disabled = page.locator('[data-oc-id="205"]');
  await disabled.locator('.ocp-eligible-reason').waitFor({ timeout: 5000 });
  await expectPanelCount(page, 1);
  assert.equal(await disabled.locator('button').evaluate(button => button.disabled), true);
  assert.equal(await page.locator('[data-oc-id="201"] .ocp-eligible-reason, [data-oc-id="203"] .ocp-eligible-reason, [data-oc-id="204"] .ocp-eligible-reason').count(), 0);
  await insert(page, '<button role="tab" aria-selected="true">Completed</button>');
  await expectPanelCount(page, 0);
  assert.deepEqual(await page.evaluate(() => testRequests), requests);
});

test('in-place changes to Torn’s CPR text and card visibility update eligibility without a request', async t => {
  const snapshot = baseSnapshot();
  delete snapshot.planner.members[0].crimes[spawned];
  const page = await load(t, snapshot);
  const requests = await page.evaluate(() => testRequests.slice());
  await insert(page, newCard([nativeRole('Hustler #1', 75)]));
  const opening = role(page, 'Hustler #1');
  await opening.locator('.ocp-cpr-reason').waitFor({ timeout: 5000 });
  await expectPanelCount(page, 0);
  // Let the initial card/notice mutations settle before changing only the
  // existing native text node. No child is added or replaced by this edit.
  await page.waitForTimeout(500);
  await opening.locator('[class*="successChance___"]').evaluate(el => { el.firstChild.data = '65'; });
  await expectPanelCount(page, 1);
  await opening.locator('.ocp-eligible-reason').waitFor({ timeout: 5000 });
  assert.equal(await opening.locator('button').isEnabled(), true);

  const crimeCard = page.locator('[data-oc-id="202"]');
  await page.waitForTimeout(500);
  await crimeCard.evaluate(el => { el.hidden = true; });
  await expectPanelCount(page, 0);
  await page.waitForTimeout(500);
  await crimeCard.evaluate(el => { el.hidden = false; });
  await expectPanelCount(page, 1);
  assert.deepEqual(await page.evaluate(() => testRequests), requests);
});

test('new crime immediately uses its catalogue rules, exact numbered slots, sorting and current availability', async t => {
  const page = await load(t);
  const requests = await page.evaluate(() => testRequests.slice());
  await expectPanelCount(page, 0);

  // Click in the same task that mounts the new crime, before the observer runs.
  await page.locator('#faction-crimes-root').evaluate((root, html) => {
    root.insertAdjacentHTML('beforeend', html);
    const refused = root.querySelector('[data-oc-id="202"] [data-fixture-role="Hustler #2"] button');
    refused.addEventListener('click', () => { window.nativeJoins++; });
    refused.click();
  }, newCard());
  assert.equal(await page.evaluate(() => nativeJoins), 0);
  await role(page, 'Hustler #1').locator('.ocp-eligible-reason').waitFor({ timeout: 5000 });
  assert.equal(await role(page, 'Hustler #1').locator('button').isEnabled(), true);
  assert.equal(await role(page, 'Hustler #2').locator('button').isDisabled(), true);
  await expectPanelCount(page, 1);
  await expectCrimeOrder(page, [202, 101]);

  await role(page, 'Hustler #1').evaluate((slot, html) => { slot.outerHTML = html; },
    nativeRole('Hustler #1', 65, { occupant: 321, planningDegrees: 360 }));
  await expectPanelCount(page, 0);
  assert.equal(await role(page, 'Hustler #1').locator('.ocp-eligible-reason').count(), 0);
  await role(page, 'Hustler #1').evaluate((slot, html) => { slot.outerHTML = html; }, nativeRole('Hustler #1', 65));
  await expectPanelCount(page, 1);
  await role(page, 'Hustler #1').locator('.ocp-eligible-reason').waitFor({ timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => testRequests), requests);
  assert.equal(await page.evaluate(() => testReadMemberPayload().payload.cprEligibleSlots.length), 0,
    'visible openings do not overwrite the saved faction snapshot');
});

for (const state of ['hidden', 'blurred']) {
  test(`a newly spawned crime is read on return from a ${state} tab, without a refresh`, async t => {
    const page = await load(t);
    const requests = await page.evaluate(() => testRequests.slice());
    await page.evaluate(state => {
      window.inactive = true;
      window.inactiveRoleReads = 0;
      if (state === 'hidden') Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => inactive ? 'hidden' : 'visible' });
      else Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => !inactive });
      for (const method of ['querySelector', 'querySelectorAll']) {
        const original = Element.prototype[method];
        Element.prototype[method] = function(...args) {
          if (inactive && this.matches('[data-oc-id], [data-fixture-role]')) window.inactiveRoleReads++;
          return original.apply(this, args);
        };
      }
      if (state === 'hidden') document.dispatchEvent(new Event('visibilitychange'));
      else window.dispatchEvent(new Event('blur'));
    }, state);
    await insert(page, newCard());
    await page.waitForTimeout(450);
    assert.equal(await page.evaluate(() => inactiveRoleReads), 0);
    await expectPanelCount(page, 0);
    await page.evaluate(state => {
      window.inactive = false;
      if (state === 'hidden') document.dispatchEvent(new Event('visibilitychange'));
      else window.dispatchEvent(new Event('focus'));
    }, state);
    await expectPanelCount(page, 1);
    await role(page, 'Hustler #1').locator('.ocp-eligible-reason').waitFor({ timeout: 5000 });
    assert.deepEqual(await page.evaluate(() => testRequests), requests);
  });
}

test('missing rules and ambiguous role controls never create a live eligible role', async t => {
  const page = await load(t);
  const requests = await page.evaluate(() => testRequests.slice());
  const ambiguous = nativeRole('Hustler #1', 65).replace(/<button[^>]*>[\s\S]*?<\/button>/, '<span>Loading</span>');
  await insert(page, newCard([ambiguous, nativeRole('Hustler #2', 65)]) +
    card(303, 'Unknown crime', [nativeRole('Hustler #1', 65)]));
  await role(page, 'Hustler #2').locator('.ocp-cpr-reason').waitFor({ state: 'attached', timeout: 5000 });
  await expectPanelCount(page, 0);
  assert.equal(await page.locator('[data-oc-id="303"] .ocp-eligible-reason').count(), 0);
  assert.equal(await role(page, 'Hustler #1').locator('.ocp-eligible-reason').count(), 0);
  assert.deepEqual(await page.evaluate(() => testRequests), requests);
});

test('two live instances of the same crime keep separate openings and counts', async t => {
  const page = await load(t);
  const requests = await page.evaluate(() => testRequests.slice());
  await insert(page, newCard() + card(303, spawned, [
    nativeRole('Hustler #1', 65, { occupant: 321, planningDegrees: 360 }), nativeRole('Hustler #2', 65),
  ]));
  await expectPanelCount(page, 1);
  const second = page.locator('[data-oc-id="303"] [data-fixture-role="Hustler #1"]');
  assert.equal(await second.locator('.ocp-eligible-reason').count(), 0);
  await second.evaluate((slot, html) => { slot.outerHTML = html; }, nativeRole('Hustler #1', 65, { disabled: true }));
  await expectPanelCount(page, 2);
  await second.locator('.ocp-eligible-reason').waitFor({ timeout: 5000 });
  assert.equal(await second.locator('button').isDisabled(), true, 'Torn keeps authority over its own Join');
  assert.deepEqual(await page.evaluate(() => testRequests), requests);
});

test('the faction’s tier-specific queue limit applies to a new instance and follows planning progress locally', async t => {
  const snapshot = baseSnapshot();
  Object.assign(snapshot.recommendationPolicy, {
    planningQueueLimitHours: 0, planningQueueWarningHours: 0,
    planningQueueByTier: { 3: { limitHours: 30, warningHours: 12 } },
  });
  const page = await load(t, snapshot);
  const requests = await page.evaluate(() => testRequests.slice());
  await insert(page, newCard([
    nativeRole('Car Thief', 70, { occupant: 331, planningDegrees: 180 }),
    nativeRole('Imitator', 70, { occupant: 332, planningDegrees: 0 }),
    nativeRole('Hustler #1', 65),
  ]).replace(' data-tier="3"', ''));
  const openRole = role(page, 'Hustler #1');
  await openRole.locator('.ocp-queue-reason').waitFor({ timeout: 5000 });
  assert.equal(await openRole.locator('button').isDisabled(), true);
  await role(page, 'Car Thief').locator('.planning___m3').evaluate(timer => {
    timer.style.background = 'conic-gradient(var(--oc-clock-planning-bg) 360deg, transparent 0)';
  });
  await openRole.locator('.ocp-queue-warning-reason').waitFor({ timeout: 5000 });
  assert.equal(await openRole.locator('button').isEnabled(), true);
  assert.deepEqual(await page.evaluate(() => testRequests), requests);
});
