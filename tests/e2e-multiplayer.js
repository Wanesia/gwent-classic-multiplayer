// End-to-end multiplayer test: two headless browser pages connect through the
// relay server, ready up, and play a full online match (one real card play +
// passes) to the end screen. Lockstep checksums run after every turn, so any
// state divergence fails the test via the desync popup.
const { chromium } = require('playwright-core');

const URL = 'http://localhost:8077/index.html?server=ws://localhost:8765';
const errors = { A: [], B: [] };

function watch(page, tag) {
	page.on('pageerror', e => {
		const msg = String(e);
		if (/play\(\)|NotAllowedError|the user didn't interact/i.test(msg)) return; // headless audio
		errors[tag].push(e.stack || msg);
	});
	page.on('console', m => {
		if (m.type() !== 'error') return;
		const txt = m.text();
		if (/ERR_|favicon|youtube|Audio|media|Permissions policy|compute-pressure/i.test(txt)) return; // offline iframe api, audio, browser policy noise
		errors[tag].push(txt);
	});
}

let failed = false;
function assert(cond, label) {
	console.log((cond ? 'PASS ' : 'FAIL ') + label);
	if (!cond) failed = true;
}

async function waitFor(page, fn, label, timeout = 30000) {
	try {
		await page.waitForFunction(fn, null, { timeout });
		return true;
	} catch (e) {
		console.log('FAIL (timeout) ' + label);
		failed = true;
		return false;
	}
}

(async () => {
	const browser = await chromium.launch();
	const A = await (await browser.newContext()).newPage(); // host
	const B = await (await browser.newContext()).newPage(); // guest
	watch(A, 'A'); watch(B, 'B');

	await A.goto(URL); await B.goto(URL);
	await A.waitForFunction(() => typeof lobby !== 'undefined');
	await B.waitForFunction(() => typeof lobby !== 'undefined');

	assert(await A.isVisible('#lobby-mode'), 'lobby menu shown on load');

	// --- lobby: create + join ---
	await A.click('#split-player');
	await A.click('#lobby-create-button');
	await waitFor(A, () => /^[2-9A-Z]{5}$/.test(document.getElementById('room-code').textContent), 'host got room code');
	const code = await A.textContent('#room-code');
	console.log('     room code: ' + code);

	await B.click('#split-player');
	await B.click('#lobby-join-button');
	await B.fill('#join-code', code); // a full 5-char code auto-submits via the input handler

	await waitFor(A, () => lobby.inMultiplayer, 'host entered deck setup');
	await waitFor(B, () => lobby.inMultiplayer, 'guest entered deck setup');
	assert(await A.isVisible('#mp-status'), 'host sees mp status strip');
	assert((await B.textContent('#start-game')).trim() === 'Ready', 'start button relabeled Ready');

	// --- ready up (host first, then guest) ---
	// Pin the shared seed (the host generates it and sends it to the guest) so
	// the deal is deterministic and the first player always holds a unit to play.
	await A.evaluate(() => { GameRNG.randomSeed = () => 1; });
	await A.evaluate(() => document.getElementById('start-game').click());
	await waitFor(B, () => lobby.remoteReady, 'guest sees host ready');
	await B.evaluate(() => document.getElementById('start-game').click());

	// --- match starts on both ---
	await waitFor(A, () => typeof game !== 'undefined' && game.state.val === 10, 'host game started');
	await waitFor(B, () => game.state.val === 10, 'guest game started');
	assert(await A.evaluate(() => mp.active && mp.role === 'host'), 'host mp session active');
	assert(await B.evaluate(() => mp.active && mp.role === 'guest'), 'guest mp session active');

	// decks were exchanged: both clients agree on each side's deck sizes
	await waitFor(A, () => player_me.hand.cards.length === 10 && player_op.hand.cards.length === 10, 'host: both hands dealt');
	await waitFor(B, () => player_me.hand.cards.length === 10 && player_op.hand.cards.length === 10, 'guest: both hands dealt');

	// --- redraw: swap one card on the host, none on the guest ---
	await waitFor(A, () => Carousel.curr, 'host redraw carousel open');
	await waitFor(B, () => Carousel.curr, 'guest redraw carousel open');
	const redrawn = await A.evaluate(() => {
		const c = Carousel.curr, name = c.container.cards[c.indices[c.index]].name;
		c.select(new Event('click'));
		return name;
	});
	await A.evaluate(() => Carousel.curr && Carousel.curr.cancel());
	await B.evaluate(() => Carousel.curr.cancel());

	// barrier: both proceed to round 1
	await waitFor(A, () => game.roundCount === 1 && game.currPlayer, 'host round 1 started');
	await waitFor(B, () => game.roundCount === 1 && game.currPlayer, 'guest round 1 started');

	// host's redraw swap must be mirrored in the guest's replica of the host hand
	const handsMatch = async () => {
		const aHand = await A.evaluate(() => player_me.hand.cards.map(c => c.name));
		const bView = await B.evaluate(() => player_op.hand.cards.map(c => c.name));
		return JSON.stringify(aHand) === JSON.stringify(bView);
	};
	assert(await handsMatch(), 'host hand identical on both clients after redraw');
	const decks = p => p.evaluate(() => [player_me, player_op].map(p => p.deck.cards.map(c => c.name)));
	const [aDecks, bDecks] = [await decks(A), await decks(B)];
	assert(JSON.stringify(aDecks[0]) === JSON.stringify(bDecks[1]) && JSON.stringify(aDecks[1]) === JSON.stringify(bDecks[0]), 'both decks in the same order on both clients after redraw');
	assert(aDecks[0].at(-1) === redrawn, 'the redrawn card is under the host deck (' + redrawn + ')');

	// coin toss agrees (host-first on A must equal op-first... i.e. same logical player)
	const firstA = await A.evaluate(() => mp.roleOf(game.firstPlayer));
	const firstB = await B.evaluate(() => mp.roleOf(game.firstPlayer));
	assert(firstA === firstB, 'both clients agree who goes first (' + firstA + ')');

	// --- play one real unit card from whoever goes first, then pass out the game ---
	const pages = { A, B };
	const firstPage = pages[firstA === 'host' ? 'A' : 'B'];
	const otherPage = firstPage === A ? B : A;

	// wait until the turn has actually started (player input enabled) — acting
	// during the round-start notifications is impossible for a real user
	await waitFor(firstPage, () => game.currPlayer === player_me
		&& !document.getElementsByTagName('main')[0].classList.contains('noclick'), 'first player has the turn');
	const played = await firstPage.evaluate(async () => {
		const card = player_me.hand.cards.find(c =>
			c.isUnit() && !c.hero && c.abilities.length === 0 &&
			["close", "ranged", "siege"].includes(c.row));
		if (!card) return null;
		ui.selectCard(card);
		await ui.selectRow(board.getRow(card, card.row, player_me));
		return card.name;
	});
	assert(played !== null, 'first player played a unit card: ' + played);

	// the play must replicate to the other client's board
	await waitFor(otherPage, () =>
		board.row.slice(0, 3).some(r => r.cards.length > 0), 'card appeared on opponent side of other client');

	// now both players pass until the game ends (checksums run every turn)
	for (const [tag, page] of Object.entries(pages)) {
		(async () => {
			for (let i = 0; i < 8; i++) {
				try {
					await page.waitForFunction(
						() => game.state.val === 100 || (game.currPlayer === player_me && !player_me.passed && !document.getElementsByTagName('main')[0].classList.contains('noclick')),
						null, { timeout: 60000 });
					if (await page.evaluate(() => game.state.val === 100)) return;
					await page.evaluate(() => document.getElementById('pass-button').click());
					await page.waitForTimeout(500);
				} catch (e) { return; }
			}
		})();
	}

	const aEnd = await waitFor(A, () => game.state.val === 100, 'host reached end screen', 90000);
	const bEnd = await waitFor(B, () => game.state.val === 100, 'guest reached end screen', 90000);

	if (aEnd && bEnd) {
		// final cross-check: explicit state checksums identical
		const sumA = await A.evaluate(() => mp.checksum());
		const sumB = await B.evaluate(() => mp.checksum());
		assert(sumA === sumB, 'final state checksums match (' + sumA + ')');
		// winner agreement: host's view of winner role == guest's view
		const winA = await A.evaluate(() => player_me.health > 0 ? mp.roleOf(player_me) : (player_op.health > 0 ? mp.roleOf(player_op) : 'draw'));
		const winB = await B.evaluate(() => player_me.health > 0 ? mp.roleOf(player_me) : (player_op.health > 0 ? mp.roleOf(player_op) : 'draw'));
		assert(winA === winB, 'both clients agree on the outcome: ' + winA);
		assert(await A.evaluate(() => game.rematch_elem.classList.contains('hide')), 'rematch button hidden online');
		// both clients keep the same final board
		const keptBoard = () => ["host", "guest"].map(role =>
			board.playerRows(mp.playerOf(role)).map(r => r.cards.map(c => c.name).join("|")).join("/")).join(" vs ");
		assert(await A.evaluate(keptBoard) === await B.evaluate(keptBoard), 'both clients keep the same final board');
		// host looks at the board, then brings the results back before the guest leaves
		await A.click('#end-close');
		assert(await A.evaluate(() => game.viewingBoard), 'host closed the results to view the board');
		await A.click('#exit-game');
		assert(await A.evaluate(() => !game.viewingBoard && !game.endScreen.classList.contains('hide')), 'host reopened the results');
	}

	// --- disconnect handling: guest closes, host gets notified over the results ---
	await B.close();
	await waitFor(A, () => !document.getElementById('popup').classList.contains('hide'), 'host sees disconnect popup');
	const popupTitle = await A.evaluate(() => document.querySelector('#popup h3').textContent);
	assert(/Disconnected/i.test(popupTitle), 'popup says opponent disconnected: "' + popupTitle + '"');
	assert(await A.evaluate(() => {
		const r = document.querySelector('#popup button').getBoundingClientRect();
		return document.getElementById('popup').contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
	}), 'disconnect popup is on top of the results');
	// the X closes the notice and keeps the results; they then only lead to the menu
	assert(await A.evaluate(() => !document.getElementById('popup-close').classList.contains('hide')), 'disconnect notice over the results has an X');
	await A.click('#popup-close');
	assert(await A.evaluate(() => document.getElementById('popup').classList.contains('hide') && !game.endScreen.classList.contains('hide')), 'closing the notice keeps the results up');
	assert(await A.evaluate(() => game.playAgainWrap_elem.classList.contains('hide') && game.customize_elem.classList.contains('hide') && !game.leave_elem.classList.contains('hide')), 'after the notice the results offer only Leave');
	await A.click('#end-close');
	assert(await A.evaluate(() => game.viewingBoard), 'host can still view the board after the opponent left');
	await A.keyboard.press('Escape');
	assert(await A.evaluate(() => !game.viewingBoard && !game.endScreen.classList.contains('hide')), 'Escape brings the results back');
	await A.click('#end-leave');
	await waitFor(A, () => !document.getElementById('lobby').classList.contains('hide'), 'host returned to main menu');
	assert(await A.evaluate(() => !lobby.leaveAfterNotice && !lobby.inMultiplayer && !document.getElementById('deck-customization').classList.contains('mp-locked')), 'leaving after the notice ends the online session');
	assert(await A.evaluate(() => !game.viewingBoard && document.getElementById('exit-game').dataset.title === 'Exit game'), 'leaving resets the board view');

	// --- the guest finishes the redraw and leaves while the host still redraws ---
	// Closing the redraw locks the board (main.noclick) after the notice opened;
	// the notice must stay clickable anyway
	const C = await (await browser.newContext()).newPage(); // second guest
	errors.C = [];
	watch(C, 'C');
	await C.goto(URL);
	await C.waitForFunction(() => typeof lobby !== 'undefined');
	await A.click('#split-player');
	await A.click('#lobby-create-button');
	await waitFor(A, () => /^[2-9A-Z]{5}$/.test(document.getElementById('room-code').textContent), 'host got a second room code');
	const code2 = await A.textContent('#room-code');
	await C.click('#split-player');
	await C.click('#lobby-join-button');
	await C.fill('#join-code', code2);
	await waitFor(A, () => lobby.inMultiplayer, 'host in deck setup again');
	await waitFor(C, () => lobby.inMultiplayer && document.getElementById('start-game').textContent.trim() === 'Ready', 'second guest in deck setup');
	await A.evaluate(() => document.getElementById('start-game').click());
	await waitFor(C, () => lobby.remoteReady, 'second guest sees host ready');
	await C.evaluate(() => document.getElementById('start-game').click());
	await waitFor(A, () => mp.active && Carousel.curr, 'host redraw open again');
	await waitFor(C, () => mp.active && Carousel.curr, 'second guest redraw open');
	await C.evaluate(() => Carousel.curr.cancel());
	await C.close();
	await waitFor(A, () => !document.getElementById('popup').classList.contains('hide'), 'host sees the disconnect popup during the redraw');
	await A.evaluate(() => Carousel.curr && Carousel.curr.cancel());
	await new Promise(r => setTimeout(r, 500));
	assert(await A.evaluate(() => {
		const b = document.querySelector('#popup button'), r = b.getBoundingClientRect();
		return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b;
	}), 'the notice can be clicked after closing the redraw');
	await A.click('#popup > div > div > button:first-child', { timeout: 5000 }).catch(() => {});
	await waitFor(A, () => !document.getElementById('lobby').classList.contains('hide'), 'host back on the menu from the notice', 5000);

	// --- the host is done redrawing, the guest leaves before finishing ---
	// "Waiting for your opponent to redraw" must not outlive the match
	const D = await (await browser.newContext()).newPage(); // third guest
	errors.D = [];
	watch(D, 'D');
	await D.goto(URL);
	await D.waitForFunction(() => typeof lobby !== 'undefined');
	await A.click('#split-player');
	await A.click('#lobby-create-button');
	await waitFor(A, () => /^[2-9A-Z]{5}$/.test(document.getElementById('room-code').textContent), 'host got a third room code');
	const code3 = await A.textContent('#room-code');
	await D.click('#split-player');
	await D.click('#lobby-join-button');
	await D.fill('#join-code', code3);
	await waitFor(A, () => lobby.inMultiplayer, 'host in deck setup a third time');
	await waitFor(D, () => lobby.inMultiplayer && document.getElementById('start-game').textContent.trim() === 'Ready', 'third guest in deck setup');
	await A.evaluate(() => document.getElementById('start-game').click());
	await waitFor(D, () => lobby.remoteReady, 'third guest sees host ready');
	await D.evaluate(() => document.getElementById('start-game').click());
	await waitFor(A, () => mp.active && Carousel.curr, 'host redraw open a third time');
	await waitFor(D, () => mp.active && Carousel.curr, 'third guest redraw open');
	await A.evaluate(() => Carousel.curr.cancel());
	await waitFor(A, () => ui.notif_elem.children[0].id === 'notif-op-redraw' && getComputedStyle(ui.notif_elem).display !== 'none', 'host told the opponent is still redrawing');
	await D.close();
	await waitFor(A, () => !document.getElementById('popup').classList.contains('hide'), 'host sees the disconnect popup while waiting');
	await new Promise(r => setTimeout(r, 500));
	const notifShown = () => A.evaluate(() => getComputedStyle(ui.notif_elem).display !== 'none' && getComputedStyle(ui.notif_elem).opacity !== '0');
	assert(!(await notifShown()), 'the waiting notice goes when the opponent leaves');
	await A.click('#popup > div > div > button:first-child');
	await waitFor(A, () => !document.getElementById('lobby').classList.contains('hide'), 'host back on the menu again');
	assert(!(await notifShown()), 'and isn\'t left on the menu');

	assert(errors.A.length === 0, 'no js errors on host' + (errors.A.length ? ': ' + errors.A.join(' | ') : ''));
	assert(errors.B.length === 0, 'no js errors on guest' + (errors.B.length ? ': ' + errors.B.join(' | ') : ''));
	assert(errors.C.length === 0, 'no js errors on the second guest' + (errors.C.length ? ': ' + errors.C.join(' | ') : ''));
	assert(errors.D.length === 0, 'no js errors on the third guest' + (errors.D.length ? ': ' + errors.D.join(' | ') : ''));

	await browser.close();
	console.log(failed ? 'RESULT: FAILED' : 'RESULT: ALL PASS');
	process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
