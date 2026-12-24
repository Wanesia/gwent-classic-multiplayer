// Looking at cards on the opponent's turn: discard piles, leaders, rows and the hand
// open, nothing can be played, and an open viewer never holds up the game.
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:8077/index.html';

let failed = false;
const errors = [];
function assert(cond, label) { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) failed = true; }
async function waitFor(page, fn, label, timeout = 30000) {
	try { await page.waitForFunction(fn, null, { timeout }); console.log('PASS ' + label); return true; }
	catch (e) { console.log('FAIL (timeout) ' + label); failed = true; return false; }
}

// Whether the open viewer shows exactly these cards
async function shows(page, cards) {
	return page.evaluate(cards => {
		const shown = Carousel.curr?.container.cards;
		return !!shown && shown.length === cards.length && cards.every((c, i) => c === shown[i]);
	}, cards);
}

(async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
	page.on('pageerror', e => { const m = String(e); if (!/play\(\)|NotAllowedError|user didn't interact/i.test(m)) errors.push(e.stack || m); });
	await page.goto(BASE);
	await page.waitForFunction(() => typeof lobby !== 'undefined' && typeof Replay !== 'undefined');
	await page.click('#split-computer');
	await page.evaluate(() => {
		GameRNG.randomSeed = () => 7;
		GameSpeed.factor = 0.05;
		dm.loadFactionDeck('realms', true);
		// Always the same opponent: some leaders change what a medic or my leader does
		const deck = JSON.parse(premade_deck[0]);
		dm.constructOpponentDeck = () => ({
			faction: deck.faction,
			leader: card_dict.find(c => c.row === 'leader' && c.deck === deck.faction),
			cards: deck.cards.map(([index, count]) => ({ index, count })),
		});
		// The computer thinks until the test lets it play
		window.held = [];
		const startTurn = ControllerAI.prototype.startTurn;
		ControllerAI.prototype.startTurn = async function (player) {
			await new Promise(r => window.held.push(r));
			return startTurn.call(this, player);
		};
		window.locked = () => document.querySelector('main').classList.contains('noclick');
		window.state = () => JSON.stringify([mp.checksum(), GameRNG.ai, game.currPlayer?.tag, player_me.leaderAvailable]);
		window.scoia = setInterval(() => Popup.curr?.selectYes(), 50);
		document.getElementById('start-game').click();
	});
	await waitFor(page, () => Carousel.curr, 'redraw open');
	await page.evaluate(() => { clearInterval(window.scoia); Carousel.curr.cancel(); });
	await page.waitForFunction(() => window.held.length || (game.currPlayer === player_me && player_me.awaitingAction));
	if (await page.evaluate(() => game.currPlayer === player_me)) {
		await page.evaluate(() => {
			const card = player_me.hand.cards.find(c => c.isUnit() && !c.abilities.length && c.row !== 'agile');
			ui.selectCard(card);
			ui.selectRow(board.getRow(card, card.row, player_me));
		});
	}
	await waitFor(page, () => window.held.length === 1 && window.locked(), "the opponent's turn, board locked");

	// Something in both discard piles and on a row
	await page.evaluate(async () => {
		for (const p of [player_me, player_op])
			for (let i = 0; i < 2; i++)
				await board.toGrave(p.deck.cards.find(c => c.isUnit()), p.deck);
		const unit = player_me.deck.cards.find(c => c.row === 'close' && !c.abilities.length);
		await board.moveTo(unit, board.getRow(unit, 'close', player_me), player_me.deck);
		window.closeRow = board.getRow(unit, 'close', player_me).elem;
		window.closeRow.id = 'test-row';
	});

	const before = await page.evaluate(() => window.state());
	for (const [what, selector, expected] of [
		["the opponent's discard pile", '#grave-op', () => player_op.grave.cards],
		['my discard pile', '#grave-me', () => player_me.grave.cards],
		["the opponent's leader", '#leader-op', () => [player_op.leader]],
		['my leader', '#leader-me', () => [player_me.leader]],
		['a row', '#test-row', () => board.getRow(player_me.leader, 'close', player_me).cards],
		['a hand card', '#hand-row > .card:first-child', () => [player_me.hand.cards[0]]],
	]) {
		await page.click(selector, { timeout: 5000 }).catch(e => assert(false, what + ' takes the click'));
		assert(await shows(page, await page.evaluateHandle(expected)), what + ' opens');
		// A real click on the middle card only closes it
		await page.click('#carousel .card-lg:nth-child(3)', { timeout: 5000 }).catch(() => assert(false, what + ': the viewer takes clicks'));
		assert(await page.evaluate(() => !Carousel.curr && window.locked()), what + ' closes, board still locked');
	}
	await page.click('#grave-op');
	await page.keyboard.press('Escape');
	assert(await page.evaluate(() => !Carousel.curr && !Popup.curr && window.locked()), 'Escape closes the viewer, board still locked');
	assert(await page.evaluate(() => window.state()) === before, 'looking changed nothing in the game');
	assert(await page.evaluate(() => getComputedStyle(document.getElementById('pass-button')).pointerEvents) === 'none', 'the pass button stays locked');

	// The opponent plays and my turn starts under an open viewer
	await page.click('#grave-op');
	await page.evaluate(() => { window.seen = Carousel.curr; window.held.shift()(); });
	await waitFor(page, () => game.currPlayer === player_me && player_me.awaitingAction, 'the game went on to my turn');
	assert(await page.evaluate(() => Carousel.curr === window.seen), 'the viewer is still open');
	await page.keyboard.press('Escape');
	assert(await page.evaluate(() => !Carousel.curr && !window.locked()), 'closing it on my turn leaves the board playable');

	// A real choice (a medic's) opening while a viewer is open
	await page.click('#grave-op');
	await page.evaluate(() => {
		window.pickDone = false;
		ui.queueSyncedCarousel(player_me, player_me.grave, 1, (c, i) => { window.picked = c.cards[i]; }, c => c.isUnit(), true).then(() => window.pickDone = true);
	});
	await page.waitForTimeout(300);
	assert(await page.evaluate(() => !window.pickDone && Carousel.curr && !Carousel.curr.bInspect), 'a real choice replaces the viewer and waits for the pick');
	await page.click('#carousel .card-lg:nth-child(3)');
	await waitFor(page, () => window.pickDone && player_me.grave.cards.includes(window.picked), 'the pick is made');

	// A double click on a medic's pick: the second click lands on the board
	// after the carousel closed, and must not open a viewer the game waits for
	await page.evaluate(() => {
		ui.enablePlayer(true); // the pick above locked the board
		const medic = new Card(card_dict.find(c => c.name === 'Dun Banner Medic'), player_me);
		player_me.hand.addCard(medic);
		ui.selectCard(medic);
		ui.selectRow(board.getRow(medic, medic.row, player_me));
	});
	await waitFor(page, () => Carousel.curr?.container === player_me.grave, "the medic's choice opens");
	const box = await (await page.$('#carousel .card-lg:nth-child(3)')).boundingBox();
	const x = box.x + box.width / 2, y = box.y + box.height / 2;
	await page.mouse.click(x, y);
	await page.waitForTimeout(40);
	await page.mouse.click(x, y);
	await waitFor(page, () => window.held.length === 1 && !Carousel.curr, 'after a double click the turn goes on, no viewer in the way', 5000);
	await page.evaluate(() => { Carousel.curr?.cancel(); window.held.shift()?.(); });
	await waitFor(page, () => game.currPlayer === player_me && player_me.awaitingAction, 'my turn again');

	// My leader can still be played from its card on my turn
	await page.evaluate(() => { player_me.canUseLeader = () => true; player_me.activateLeader = async () => { window.leaderUsed = true; }; });
	await page.click('#leader-me');
	await page.click('#carousel .card-lg:nth-child(3)');
	await waitFor(page, () => window.leaderUsed, 'my leader still plays on my turn');

	// After the match an unused leader can only be looked at
	await page.evaluate(() => game.endGame());
	await page.click('#end-close');
	await page.click('#leader-me');
	await page.click('#carousel .card-lg:nth-child(3)');
	assert(await page.evaluate(() => !Carousel.curr && !window.locked()), 'looking at an unused leader after the match leaves the board clickable');

	assert(errors.length === 0, 'no js errors' + (errors.length ? ': ' + errors.slice(0, 5).join(' | ') : ''));
	await browser.close();
	console.log(failed ? 'RESULT: FAILED' : 'RESULT: ALL PASS');
	process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
