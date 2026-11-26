const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { before, after } = require('node:test');
const { chromium } = require('playwright');

const source = readFileSync(join(__dirname, '../oc-planner-recommendations.user.js'), 'utf8');
const panel = '#askeladds-oc-planner-panel';
const route = 'https://www.torn.com/factions.php?step=your&type=1#/tab=crimes';
const crime = `<article data-crime-id="101"><h3>Test OC</h3>
  <div class="slot"><span class="title">Driver</span><button class="native-join">Join</button></div></article>`;
const fixture = `<style>body{margin:0;background:#222;color:#eee;font:14px Arial}
  #mainContainer{max-width:980px;margin:auto;padding:12px;box-sizing:border-box}
  article{margin:12px 0;padding:12px;background:#444}</style>
  <main id="mainContainer"><div class="content-wrapper"><nav>Faction navigation</nav>
  <div id="faction-crimes-root">${crime}</div></div></main>`;
let browser;
before(async () => { browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) }); });
after(async () => { await browser?.close(); });

async function open(t, { url = route, html = fixture, saved = false, cpr = false, width = 1000, deferProfile = false, deferPlanner = false, plannerSnapshot = null, cacheSchemaVersion = 15, clockTime, savedSort, cachedPayload } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 800 } });
  t.after(() => context.close());
  const page = await context.newPage();
  if (clockTime) await page.clock.install({ time: clockTime });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'no browser exceptions'));
  // Every browser request is intercepted. No live Torn/backend traffic or real keys.
  await context.route('**/*', request => request.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(url);
  await page.evaluate(({ saved, cpr, deferProfile, deferPlanner, plannerSnapshot, cacheSchemaVersion, savedSort, cachedPayload }) => {
    const key = 'test-only';
    const profile = { player_id: 123, name: 'Test member', faction: { faction_id: 41309 } };
    const payload = {
      memberId: 123, memberName: 'Test member', factionId: '41309', recommendationMode: cpr ? 'cpr' : 'plan',
      recommendations: cpr ? [] : [{ crimeId: 101, crimeName: 'Test OC', role: 'Driver', position: 'Driver', planningStep: 1 }],
      planningSteps: [], unassigned: [], flexibleSlots: [], warnings: [],
      cprEligibleSlots: cpr ? [{ crimeId: 101, crimeName: 'Test OC', role: 'Driver', position: 'Driver' }] : [],
      cprMemberStatus: 'eligible', cprOpenSlotCount: 1, cprIneligibleCount: 0, cprMissingCount: 0,
    };
    Object.assign(payload, cachedPayload || {});
    const cache = new Map();
    if (savedSort !== undefined) cache.set('askeladds_oc_planner_sort', savedSort);
    if (saved) {
      cache.set('askeladds_oc_planner_api_key', key);
      cache.set('askeladds_oc_planner_profile', JSON.stringify({ keyCacheId: '9:test:only', profile, savedAt: new Date().toISOString() }));
      cache.set('askeladds_oc_planner_member_payload', JSON.stringify({ schemaVersion: cacheSchemaVersion, keyCacheId: '9:test:only', memberId: 123, factionId: '41309', checkedAt: Date.now() / 1000, snapshotRevision: 'fixture', payload }));
      cache.set('askeladds_oc_planner_position', JSON.stringify({ left: 1800, top: 1500 }));
    }
    window.GM_getValue = (key, fallback) => cache.has(key) ? cache.get(key) : fallback;
    window.GM_setValue = (key, value) => cache.set(key, value);
    window.GM_deleteValue = key => cache.delete(key);
    window.testMenu = {};
    window.GM_registerMenuCommand = (name, fn) => { window.testMenu[name] = fn; };
    window.testCalls = [];
    window.testRequests = [];
    window.testPlannerRevisions = [];
    window.testProfileResponse = profile;
    window.testPlannerSnapshot = plannerSnapshot;
    window.testReadMemberPayload = () => JSON.parse(cache.get('askeladds_oc_planner_member_payload') || 'null');
    window.testReadSortPreference = () => cache.get('askeladds_oc_planner_sort');
    window.GM_xmlhttpRequest = options => {
      const url = new URL(options.url);
      window.testCalls.push(url.pathname);
      window.testRequests.push({ path: url.pathname, method: options.method || 'GET', data: options.data || '' });
      if (url.pathname.endsWith('/bot-alerts')) window.testPlannerRevisions.push(url.searchParams.get('revision'));
      const currentSnapshot = window.testPlannerSnapshot;
      const payload = options.url.includes('api.torn.com') ? window.testProfileResponse
        : currentSnapshot && url.pathname.endsWith('/bot-alerts')
          ? url.searchParams.get('revision') === currentSnapshot.revision
            ? { notModified: true, revision: currentSnapshot.revision, recommendationPolicy: currentSnapshot.recommendationPolicy }
            : currentSnapshot
          : { notModified: saved, recommendationPolicy: { mode: cpr ? 'cpr' : 'plan' } };
      const respond = () => options.onload({ status: 200, responseHeaders: 'content-type: application/json', responseText: JSON.stringify(payload) });
      if (deferProfile && options.url.includes('api.torn.com')) window.testResolveProfile = respond;
      else if (deferPlanner && url.pathname.endsWith('/bot-alerts')) window.testResolvePlanner = respond;
      else queueMicrotask(respond);
    };
    window.nativeJoins = 0;
    document.querySelector('.native-join')?.addEventListener('click', () => { window.nativeJoins++; });
  }, { saved, cpr, deferProfile, deferPlanner, plannerSnapshot, cacheSchemaVersion, savedSort, cachedPayload });
  await page.addScriptTag({ content: source });
  return page;
}

// Torn's CSS-module markup keeps the role title and Join in separate header/body
// children of the card, with additional title classes inside the body.
function nativeRole(position, cpr, { disabled = false, occupant, planningDegrees } = {}) {
  return `<div class="wrapper___a3${occupant ? '' : ' waitingJoin___b4'}" data-fixture-role="${position}">
    <div class="slotHeader___c5"><span class="title___d6">${position.toUpperCase()}
      <span class="successChance___e7">${cpr ?? '—'}</span></span>
      ${planningDegrees === undefined ? '' : `<span class="planning___m3" style="background: conic-gradient(var(--oc-clock-planning-bg) ${planningDegrees}deg, transparent 0)"></span>`}
    </div>
    <div class="slotBody___f8"><span class="title___g9">Role details</span>
      ${occupant ? `<a href="/profiles.php?XID=${occupant}">Occupied</a>` : `
        <div class="joinContainer___h0"><span>24hrs</span><div class="joinButtonContainer___j1">
          <button class="joinButton___k2"${disabled ? ' disabled' : ''}><span>Join</span></button>
        </div></div>`}
    </div></div>`;
}

function nativeCrime(id, roles) {
  return `<article data-oc-id="${id}"><h3 class="panelTitle___p3">Test OC</h3>${roles.join('')}</article>`;
}

// The visual order is the user-facing contract. A sorting implementation may
// use layout order while leaving Torn's React-owned DOM and handlers intact.
async function visualCrimeOrder(page) {
  return page.locator('#faction-crimes-root > [data-oc-id]').evaluateAll(cards => cards
    .map((card, index) => ({ id: Number(card.dataset.ocId), index, rect: card.getBoundingClientRect() }))
    .filter(card => card.rect.width > 0 && card.rect.height > 0)
    .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left || a.index - b.index)
    .map(card => card.id));
}

async function expectCrimeOrder(page, expected) {
  try { await page.waitForFunction(expected => {
    const cards = [...document.querySelectorAll('#faction-crimes-root > [data-oc-id]')]
      .map((card, index) => ({ id: Number(card.dataset.ocId), index, rect: card.getBoundingClientRect() }))
      .filter(card => card.rect.width > 0 && card.rect.height > 0)
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left || a.index - b.index)
      .map(card => card.id);
    return JSON.stringify(cards) === JSON.stringify(expected);
  }, expected, { timeout: 5000 }); } catch (error) {
    assert.deepEqual(await visualCrimeOrder(page), expected, `visual crime order did not settle: ${error.message}`);
    throw error;
  }
  assert.deepEqual(await visualCrimeOrder(page), expected);
}

module.exports = { source, panel, route, crime, fixture, open, nativeRole, nativeCrime, visualCrimeOrder, expectCrimeOrder };
