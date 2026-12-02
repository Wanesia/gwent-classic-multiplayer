// Player names: the optional name and "show your opponent's name" box on the
// vs Player screen, saved cleaned; a name shows on both players' boards, chat
// logs, match history and replays as plain text; no name shows "You" or
// "Opponent", names switched off hide only the opponent's; names from
// imported files are cleaned too.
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
const ready = page => page.waitForFunction(() => typeof lobby !== 'undefined' && typeof MatchHistory !== 'undefined');
const opName = page => page.evaluate(() => document.getElementById('name-op').textContent);
const myName = page => page.evaluate(() => document.getElementById('name-me').textContent);
const latest = page => page.evaluate(async () => {
	await new Promise(r => setTimeout(r, 300));
	await MatchHistory.ready;
	return (await MatchHistory.list())[0];
});

// Host and guest in a friend room, both past the redraw
async function startMatch(A, B) {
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
	await waitFor(B, () => lobby.remoteReady, 'guest sees the host ready');
	await B.evaluate(() => document.getElementById('start-game').click());
	for (const P of [A, B]) {
		await waitFor(P, () => mp.active && Carousel.curr, 'redraw open');
		await P.evaluate(() => Carousel.curr.cancel());
	}
}

(async () => {
	const browser = await chromium.launch();
	const A = await (await browser.newContext()).newPage();
	const B = await (await browser.newContext()).newPage();
	watch(A, 'A'); watch(B, 'B');
	await A.goto(URL); await B.goto(URL);
	await ready(A); await ready(B);

	// --- the settings on the vs Player screen ---
	await A.click('#split-player');
	assert(await A.isVisible('#player-name') && await A.isVisible('#show-opponent-name'), 'name and show-name box are on the vs Player screen');
	assert(await A.evaluate(() => document.getElementById('player-name').value === '' && document.getElementById('show-opponent-name').checked),
		'no name and opponent names shown by default');
	assert(await A.getAttribute('#player-name', 'placeholder') === 'Optional', 'placeholder says the name is optional');
	// HTML stays text; bidi controls go, runs of spaces become one
	await A.fill('#player-name', '  <b>Geralt</b>‮   x ');
	await A.press('#player-name', 'Enter');
	const saved = '<b>Geralt</b> x';
	assert(await A.evaluate(() => document.getElementById('player-name').value) === saved
		&& await A.evaluate(() => Settings.playerName.get()) === saved, 'leaving the field saves the name cleaned (' + await A.evaluate(() => Settings.playerName.get()) + ')');
	await A.reload(); await ready(A);
	assert(await A.evaluate(() => document.getElementById('player-name').value) === saved, 'the name survives a reload');
	assert(await A.evaluate(() => PlayerName.clean('a'.repeat(50)).length === 32 && PlayerName.clean(42) === '' && PlayerName.clean('   ') === ''),
		'names are cut to 32 characters, non-strings and blanks are no name');

	// --- a match: the guest has no name ---
	await startMatch(A, B);
	assert(await B.evaluate(() => lobby.peerName) === saved && await opName(B) === saved, 'the guest sees the host\'s name on the board');
	assert(await B.evaluate(() => document.querySelector('#name-op b') === null), 'the name is shown as text, not HTML');
	assert(await A.evaluate(() => lobby.peerName) === '' && await opName(A) === 'Opponent', 'no name shows as "Opponent"');
	assert(await myName(A) === saved, 'your own side shows your name');
	assert(await myName(B) === 'You', 'without a name your own side says "You"');
	// a name too long for the board is cut with "…", and shown in full on hover
	await waitFor(B, () => game.roundCount === 1 && game.currPlayer, 'guest round 1 started');
	const hoverTitle = async name => {
		await B.evaluate(n => { document.querySelector('#name-op > span').textContent = n; }, name);
		await B.mouse.move(5, 5);
		await B.hover('#name-op');
		return B.evaluate(() => document.getElementById('name-op').getAttribute('data-title'));
	};
	assert(await hoverTitle('Cirilla Fionna Ellen Riannon') === 'Cirilla Fionna Ellen Riannon', 'a name cut on the board shows in full on hover');
	assert(await hoverTitle('Geralt') === null, 'a name that fits has no hover title');
	await B.evaluate(n => { document.querySelector('#name-op > span').textContent = n; }, saved);

	// the chat log labels both players' lines with their names
	await A.click('#chat-input');
	await A.keyboard.type('hello');
	await A.keyboard.press('Enter');
	await waitFor(B, () => document.querySelector('#chat-log-list .chat-entry-op'), 'guest got the chat line');
	assert(await B.evaluate(() => document.querySelector('#chat-log-list .chat-entry-op .chat-entry-who').textContent) === saved, 'chat log labels the opponent\'s line with their name');
	assert(await A.evaluate(() => document.querySelector('#chat-log-list .chat-entry-me .chat-entry-who').textContent) === saved, 'and your own line with yours');

	// the host leaves: the guest's history and replay keep the name
	await A.close();
	await waitFor(B, () => !document.getElementById('popup').classList.contains('hide'), 'guest sees the disconnect popup');
	const rec = await latest(B);
	assert(rec.result === 'walkover' && rec.opName === saved && !('meName' in rec), 'the match history keeps the opponent\'s name, and no own name without one');
	const replay = await B.evaluate(id => HistoryDB.get('replays', id), rec.id);
	assert(replay && replay.opName === saved, 'so does the replay');
	await B.click('#popup > div > div > button:first-child');
	await waitFor(B, () => !document.getElementById('lobby').classList.contains('hide'), 'guest back on the menu');

	const histName = () => B.evaluate(() => {
		const e = document.querySelector('#history-modal .hist-row .hist-player-op');
		return e ? e.textContent : null;
	});
	await B.click('#lobby-history-toggle');
	await waitFor(B, () => document.querySelector('#history-modal .hist-row'), 'history lists the match');
	assert(await histName() === saved, 'the history row shows the opponent\'s name');
	const watchReplay = () => B.evaluate(async id => {
		HistoryUI.close();
		ReplayUI.open(await HistoryDB.get('replays', id));
	}, rec.id);
	await watchReplay();
	await waitFor(B, () => mp.replay, 'replay running');
	assert(await opName(B) === saved, 'the replay shows the opponent\'s name');
	await B.evaluate(() => ReplayUI.exit());

	// --- names switched off ---
	await B.evaluate(() => Settings.showOpponentName.setEnabled(false));
	await watchReplay();
	await waitFor(B, () => mp.replay, 'replay running again');
	assert(await opName(B) === 'Opponent', 'with names off the replay says "Opponent"');
	await B.evaluate(() => ReplayUI.exit());
	await B.reload(); await ready(B);
	assert(await B.evaluate(() => !document.getElementById('show-opponent-name').checked), 'the box stays unticked after a reload');
	await B.click('#lobby-history-toggle');
	await waitFor(B, () => document.querySelector('#history-modal .hist-row'), 'history lists the match again');
	assert(await histName() === null, 'with names off the history row shows no name');
	await B.keyboard.press('Escape');

	const C = await (await browser.newContext()).newPage();
	watch(C, 'C');
	await C.goto(URL); await ready(C);
	await C.evaluate(() => Settings.playerName.set('Ciri'));
	await B.evaluate(() => Settings.playerName.set('Lambert'));
	await startMatch(C, B);
	assert(await B.evaluate(() => lobby.peerName) === 'Ciri' && await opName(B) === 'Opponent', 'with names off a named opponent is "Opponent" on the board');
	assert(await myName(B) === 'Lambert' && await opName(C) === 'Lambert', 'names off still shows your own name, and sends it');
	await B.close();
	await waitFor(C, () => !document.getElementById('popup').classList.contains('hide'), 'host sees the disconnect popup');
	const recC = await latest(C);
	assert(recC.meName === 'Ciri' && recC.opName === 'Lambert', 'the history keeps both names (' + recC.meName + ' / ' + recC.opName + ')');
	await C.click('#popup > div > div > button:first-child');
	await C.click('#lobby-history-toggle');
	await waitFor(C, () => document.querySelector('#history-modal .hist-row'), 'host\'s history lists the match');
	assert(await C.evaluate(() => [...document.querySelectorAll('#history-modal .hist-row:first-child .hist-player')].map(e => e.className + '=' + e.textContent).join()) ===
		'hist-player hist-player-me=Ciri,hist-player hist-player-op=Lambert', 'the history row shows both names on their sides');
	await C.evaluate(() => HistoryUI.close());
	await C.evaluate(async id => ReplayUI.open(await HistoryDB.get('replays', id)), recC.id);
	await waitFor(C, () => mp.replay, 'host\'s replay running');
	assert(await myName(C) === 'Ciri' && await opName(C) === 'Lambert', 'the replay shows both names');
	await C.evaluate(() => Settings.playerName.set('Renamed'));
	await C.evaluate(() => ReplayUI.exit());
	await C.evaluate(() => HistoryUI.close());
	await C.evaluate(async id => ReplayUI.open(await HistoryDB.get('replays', id)), recC.id);
	await waitFor(C, () => mp.replay, 'host\'s replay running again');
	assert(await myName(C) === 'Ciri', 'renaming later doesn\'t change old replays');
	await C.evaluate(() => ReplayUI.exit());

	// --- imported files ---
	const cleaned = await C.evaluate(() => {
		const leader = card_dict.find(c => c.row === 'leader' && c.deck === 'realms').name;
		const m = { id: 'imp-1', ts: Date.now() - 1000, ver: '1.4.1', mode: 'friend', status: 'done', result: 'win',
			me: { faction: 'realms', leader }, op: { faction: 'realms', leader }, rounds: [] };
		const ok = HistoryValidate.summary({ ...m, meName: '<i>Me</i>', opName: ' Yen\u0000nefer ' + 'x'.repeat(40) });
		const none = HistoryValidate.summary({ ...m, meName: ['x'], opName: { evil: 1 } });
		const old = HistoryValidate.summary(m);
		return { me: ok && ok.meName, op: ok && ok.opName, none: none && ('opName' in none || 'meName' in none), old: old && ('opName' in old || 'meName' in old) };
	});
	assert(cleaned.op === 'Yen nefer xxxxxxxxxxxxxxxxxxxxxx' &&cleaned.me === '<i>Me</i>', 'imported names are cleaned and cut (' + cleaned.me + ' / ' + cleaned.op + ')');
	assert(cleaned.none === false && cleaned.old === false, 'bad or missing imported names are left out');

	assert(errors.length === 0, 'no page errors' + (errors.length ? ':\n  ' + errors.join('\n  ') : ''));
	await browser.close();
	console.log(failed ? '\nSOME TESTS FAILED' : '\nALL TESTS PASSED');
	process.exit(failed ? 1 : 0);
})();
