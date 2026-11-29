// Player portraits: the picker on the vs Player screen (default first, saved,
// back to the default), both portraits on the board in an online match, what
// was sent kept even if another tab changes it before the start, the opponent's
// portrait hidden with their name, history and replays keeping both, cleared
// for a match vs Computer, and ids not in the list never used.
const { chromium } = require('playwright-core');

const URL = 'http://localhost:8077/index.html?server=ws://localhost:8765';
const errors = [];

let failed = false;
function assert(cond, label) {
	console.log((cond ? 'PASS ' : 'FAIL ') + label);
	if (!cond) failed = true;
}
async function waitFor(page, fn, label, timeout = 30000, arg = null) {
	try { await page.waitForFunction(fn, arg, { timeout }); return true; }
	catch (e) { console.log('FAIL (timeout) ' + label); failed = true; return false; }
}
function watch(page, tag) {
	page.on('pageerror', e => { const m = String(e); if (!/play\(\)|NotAllowedError|user didn't interact/i.test(m)) errors.push(tag + ': ' + (e.stack || m)); });
	page.on('console', m => { if (m.type() === 'error' && !/ERR_|favicon|youtube|Audio|media|Permissions policy|compute-pressure/i.test(m.text())) errors.push(tag + ': ' + m.text()); });
}
const ready = page => page.waitForFunction(() => typeof PlayerPic !== 'undefined' && typeof MatchHistory !== 'undefined');
// The portrait id on a side of the board, "" for the silhouette
const boardPic = (page, tag) => page.evaluate(tag => {
	const e = document.querySelector('#stats-' + tag + ' .profile-img');
	const m = /portraits\/([a-z]+)\.jpg/.exec(e.style.getPropertyValue('--pic'));
	return e.classList.contains('has-pic') && m ? m[1] : '';
}, tag);
const latest = page => page.evaluate(async () => {
	await new Promise(r => setTimeout(r, 300));
	await MatchHistory.ready;
	return (await MatchHistory.list())[0];
});
const pickerOpen = page => page.evaluate(() => !document.getElementById('pic-modal').classList.contains('hide'));
const onCell = page => page.evaluate(() => document.querySelector('#pic-modal .pic-cell.on').dataset.pic);

(async () => {
	const browser = await chromium.launch();
	const A = await (await browser.newContext()).newPage();
	const B = await (await browser.newContext()).newPage();
	watch(A, 'A'); watch(B, 'B');
	await A.goto(URL); await B.goto(URL);
	await ready(A); await ready(B);

	// --- the picker ---
	await A.click('#split-player');
	assert(await A.evaluate(() => Settings.playerPic.get() === '' && !document.getElementById('player-pic').classList.contains('has-pic')), 'no portrait by default: the button shows the silhouette');
	await A.click('#player-pic');
	assert(await pickerOpen(A), 'the button opens the picker');
	assert(await A.evaluate(() => document.querySelectorAll('#pic-modal .pic-cell').length) === 25 && await onCell(A) === '', '24 portraits after the default, which is selected');
	assert(await A.evaluate(() => document.querySelector('#pic-modal .pic-cell').getAttribute('data-title')) === 'No portrait'
		&& await A.evaluate(() => document.querySelector('#pic-modal [data-pic="geralt"]').getAttribute('data-title')) === 'Geralt of Rivia', 'cells are named after their cards');
	assert(await A.evaluate(() => ['foltest', 'eredin', 'ermion', 'saskia'].map(id => document.querySelector(`#pic-modal [data-pic="${id}"]`).getAttribute('data-title')).join()) === 'Foltest,Eredin,Mousesack,Saskia', 'some by a shorter name, or the one players know');
	await A.keyboard.press('Escape');
	assert(!(await pickerOpen(A)), 'Escape closes it');
	await A.click('#player-pic');
	await A.click('#pic-modal [data-pic="ciri"]');
	assert(!(await pickerOpen(A)) && await A.evaluate(() => Settings.playerPic.get()) === 'ciri', 'a pick is saved and closes the picker');
	assert(await A.evaluate(() => document.getElementById('player-pic').classList.contains('has-pic') && /ciri/.test(document.getElementById('player-pic').style.backgroundImage)), 'the button shows it');
	await A.click('#player-pic');
	assert(await onCell(A) === 'ciri', 'reopened, the pick is selected');
	await A.click('#pic-modal .pic-cell[data-pic=""]');
	assert(await A.evaluate(() => Settings.playerPic.get()) === '' && await A.evaluate(() => !document.getElementById('player-pic').classList.contains('has-pic')), 'the default can be picked again');
	await A.click('#player-pic');
	await A.click('#pic-modal [data-pic="geralt"]');
	await A.reload(); await ready(A);
	assert(await A.evaluate(() => PlayerPic.own()) === 'geralt' && await A.evaluate(() => /geralt/.test(document.getElementById('player-pic').style.backgroundImage)), 'the pick survives a reload');
	assert(await A.evaluate(() => ['../x\')', 'toString', '__proto__', 42, null, 'Geralt'].every(v => PlayerPic.clean(v) === '') && PlayerPic.clean('roach') === 'roach'),
		'only ids in the list count');

	// --- a match: what was sent is what's shown, even if another tab changes it ---
	await A.evaluate(() => Settings.playerName.set('Wolf'));
	await B.evaluate(() => Settings.playerPic.set('eredin'));
	await A.click('#split-player');
	await A.click('#lobby-create-button');
	await waitFor(A, () => /^[2-9A-Z]{5}$/.test(document.getElementById('room-code').textContent), 'host got a room code');
	const code = await A.textContent('#room-code');
	await B.click('#split-player');
	await B.click('#lobby-join-button');
	await B.fill('#join-code', code);
	await waitFor(A, () => lobby.inMultiplayer, 'host in deck setup');
	await waitFor(B, () => lobby.inMultiplayer, 'guest in deck setup');
	await A.evaluate(() => document.getElementById('start-game').click());
	await A.evaluate(() => { Settings.playerName.set('Other'); Settings.playerPic.set('ciri'); }); // as another tab would
	await waitFor(B, () => lobby.remoteReady, 'guest sees the host ready');
	await B.evaluate(() => document.getElementById('start-game').click());
	for (const P of [A, B]) {
		await waitFor(P, () => mp.active && Carousel.curr, 'redraw open');
		await P.evaluate(() => Carousel.curr.cancel());
	}
	assert(await boardPic(A, 'me') === 'geralt' && await boardPic(A, 'op') === 'eredin', 'host: both portraits on the board');
	assert(await boardPic(B, 'me') === 'eredin' && await boardPic(B, 'op') === 'geralt', 'guest: both portraits on the board');
	assert(await A.evaluate(() => document.getElementById('name-me').textContent) === 'Wolf' && await B.evaluate(() => document.getElementById('name-op').textContent) === 'Wolf',
		'a name changed after readying up isn\'t what either side shows');
	assert(await A.evaluate(() => document.querySelector('#stats-me .profile-img > div > div').style.backgroundImage.includes('deck_shield')), 'the faction shield stays on top');

	// the host leaves; the guest's history and replay keep both portraits
	await A.close();
	await waitFor(B, () => !document.getElementById('popup').classList.contains('hide'), 'guest sees the disconnect popup');
	const rec = await latest(B);
	assert(rec.mePic === 'eredin' && rec.opPic === 'geralt' && rec.opName === 'Wolf', 'the match history keeps both portraits');
	const replay = await B.evaluate(id => HistoryDB.get('replays', id), rec.id);
	assert(replay.mePic === 'eredin' && replay.opPic === 'geralt', 'so does the replay');
	await B.click('#popup > div > div > button:first-child');
	await waitFor(B, () => !document.getElementById('lobby').classList.contains('hide'), 'guest back on the menu');

	const watchReplay = () => B.evaluate(async id => ReplayUI.open(await HistoryDB.get('replays', id)), rec.id);
	await watchReplay();
	await waitFor(B, () => mp.replay, 'replay running');
	assert(await boardPic(B, 'me') === 'eredin' && await boardPic(B, 'op') === 'geralt', 'the replay shows both portraits');
	await B.evaluate(() => ReplayUI.exit());

	// --- names off hides the opponent's portrait too ---
	await B.evaluate(() => { HistoryUI.close(); Settings.showOpponentName.setEnabled(false); });
	await watchReplay();
	await waitFor(B, () => mp.replay, 'replay running again');
	assert(await boardPic(B, 'op') === '' && await boardPic(B, 'me') === 'eredin', 'with names off the opponent\'s portrait is hidden, your own stays');
	await B.evaluate(() => ReplayUI.exit());
	await B.evaluate(() => HistoryUI.close());
	assert(await B.evaluate(() => document.querySelector('label:has(#show-opponent-name) span').textContent) === 'Show your opponent\'s name and portrait', 'the box says it covers the portrait');

	// --- vs Computer: no portraits left over ---
	await B.click('#split-computer');
	await B.evaluate(() => document.getElementById('start-game').click());
	await waitFor(B, () => Carousel.curr, 'single-player redraw open');
	assert(await boardPic(B, 'me') === '' && await boardPic(B, 'op') === '', 'a match vs Computer shows the silhouettes');

	// --- imported files ---
	const imported = await B.evaluate(() => {
		const leader = card_dict.find(c => c.row === 'leader' && c.deck === 'realms').name;
		const m = { id: 'imp-1', ts: Date.now() - 1000, ver: '1.4.1', mode: 'friend', status: 'done', result: 'win',
			me: { faction: 'realms', leader }, op: { faction: 'realms', leader }, rounds: [] };
		const r = HistoryValidate.summary({ ...m, mePic: 'triss', opPic: '../../x\')' });
		return { me: r.mePic, op: 'opPic' in r };
	});
	assert(imported.me === 'triss' && imported.op === false, 'an imported known portrait is kept, an unknown one dropped');

	assert(errors.length === 0, 'no page errors' + (errors.length ? ':\n  ' + errors.join('\n  ') : ''));
	await browser.close();
	console.log(failed ? '\nSOME TESTS FAILED' : '\nALL TESTS PASSED');
	process.exit(failed ? 1 : 0);
})();
