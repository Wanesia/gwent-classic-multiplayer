// The three Skellige leaders from the physical game (Harald an Craite, Arnjolf, Eist
// Tuirseach): each is used in an online match and must resolve identically on both
// clients (same rows, weather, deck order and checksums), then the AI's side of each
// ability is checked against the computer opponent.
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const URL = 'http://localhost:8077/index.html?server=ws://localhost:8765';
const LEADERS = {
	harald: "Harald an Craite - The Cripple",
	arnjolf: "Arnjolf - The Patricide",
	eist: "Eist Tuirseach - King of Cintra",
};

let failed = false;
function assert(cond, label) {
	console.log((cond ? 'PASS ' : 'FAIL ') + label);
	if (!cond) failed = true;
}
async function waitFor(page, fn, label, timeout = 30000, arg) {
	try { await page.waitForFunction(fn, arg, { timeout }); return true; }
	catch (e) { console.log('FAIL (timeout) ' + label); failed = true; return false; }
}

function watch(page, errors) {
	page.on('pageerror', e => {
		const msg = String(e);
		if (/play\(\)|NotAllowedError|the user didn't interact/i.test(msg)) return;
		errors.push(e.stack || msg);
	});
	page.on('console', m => {
		if (m.type() !== 'error') return;
		if (/ERR_|favicon|youtube|Audio|media|Permissions policy|compute-pressure/i.test(m.text())) return;
		errors.push(m.text());
	});
}

const myTurn = () => game.currPlayer === player_me && !document.getElementsByTagName('main')[0].classList.contains('noclick');

// Removes the named cards from the first player's hand and deck and adds new ones, on
// its own client (player_me) and on the opponent's replica of it (player_op)
async function setCards(P, O, { remove = [], hand = [], deck = [] }) {
	const handNames = await P.evaluate(({ remove, hand, deck }) => {
		const mk = n => new Card(card_dict.find(c => c.name === n), player_me);
		[player_me.hand, player_me.deck].forEach(con => con.cards.filter(c => remove.includes(c.name)).forEach(c => con.removeCard(c)));
		hand.forEach(n => player_me.hand.addCard(mk(n)));
		deck.forEach(n => player_me.deck.addCard(mk(n)));
		return player_me.hand.cards.map(c => c.name);
	}, { remove, hand, deck });
	await O.evaluate(({ remove, hand, deck, handNames }) => {
		const mk = n => new Card(card_dict.find(c => c.name === n), player_op);
		[player_op.hand, player_op.deck].forEach(con => con.cards.filter(c => remove.includes(c.name)).forEach(c => con.removeCard(c)));
		// same hand order as the owner's sorted hand, since plays are sent as hand indices
		const pool = player_op.hand.cards.concat(hand.map(mk));
		player_op.hand.cards = handNames.map(n => pool.splice(pool.findIndex(c => c.name === n), 1)[0]);
		player_op.hand.resize();
		deck.forEach(n => player_op.deck.addCard(mk(n)));
	}, { remove, hand, deck, handNames });
}

// The first player's side as seen by its own client (mine) or by the opponent's
const sideOf = (page, mine) => page.evaluate(mine => {
	const p = mine ? player_me : player_op;
	return {
		hand: p.hand.cards.map(c => c.name).join('|'),
		deck: p.deck.cards.map(c => c.name).join('|'),
		rows: board.playerRows(p).map(r => (r.special ? '[' + r.special.name + ']' : '') + r.cards.map(c => c.name).join('|')).join('/'),
		weather: weather.cards.map(c => c.name).join('|'),
		leaderUsed: !p.leaderAvailable,
	};
}, mine);

// Gives the turn back to the first player (P): the other one (O) passes if it's its turn
async function passIfTheirTurn(P, O) {
	const ready = async () => (await O.evaluate(myTurn)) || ((await O.evaluate(() => player_me.passed)) && (await P.evaluate(myTurn)));
	const until = Date.now() + 30000;
	while (!(await ready()) && Date.now() < until)
		await P.waitForTimeout(200);
	if (await O.evaluate(myTurn))
		await O.evaluate(() => document.getElementById('pass-button').click());
}

// Opens the leader card and confirms it, the same way a player does
async function useLeader(page) {
	await page.evaluate(() => player_me.elem_leader.click());
	await waitFor(page, () => Carousel.curr, 'leader card opened');
	await page.evaluate(() => { Carousel.curr.select({ stopPropagation() {} }); }); // not awaited: the leader may wait for a further choice
}

async function playToRow(page, name, rowName) {
	await page.evaluate(({ name, rowName }) => {
		const c = player_me.hand.cards.find(c => c.name === name);
		ui.selectCard(c);
		ui.selectRow(board.getRow(c, rowName, player_me));
	}, { name, rowName });
}

// Starts an online match where the host plays Skellige with the given leader, and
// returns the client of the player who uses it (P) and the other one (O)
async function startMatch(browser, leader) {
	const errors = [];
	const A = await (await browser.newContext()).newPage(); // host, plays the leader
	const B = await (await browser.newContext()).newPage(); // guest
	watch(A, errors); watch(B, errors);
	await A.goto(URL); await B.goto(URL);
	await A.waitForFunction(() => typeof lobby !== 'undefined');
	await B.waitForFunction(() => typeof lobby !== 'undefined');
	await A.click('#split-player');
	await A.click('#lobby-create-button');
	await waitFor(A, () => /^[2-9A-Z]{5}$/.test(document.getElementById('room-code').textContent), 'host got room code');
	const code = await A.textContent('#room-code');
	await B.click('#split-player');
	await B.click('#lobby-join-button');
	await B.fill('#join-code', code);
	await waitFor(A, () => lobby.inMultiplayer, 'host entered deck setup');
	await waitFor(B, () => lobby.inMultiplayer, 'guest entered deck setup');

	await A.evaluate(name => {
		dm.loadFactionDeck('skellige');
		dm.setLeader(card_dict.findIndex(c => c.name === name));
		GameRNG.randomSeed = () => 1;
	}, leader);
	await A.evaluate(() => document.getElementById('start-game').click());
	await waitFor(B, () => lobby.remoteReady, 'guest sees host ready');
	await B.evaluate(() => document.getElementById('start-game').click());
	await waitFor(A, () => typeof game !== 'undefined' && game.state.val === 10, 'host game started');
	await waitFor(B, () => game.state.val === 10, 'guest game started');
	await waitFor(A, () => Carousel.curr, 'host redraw carousel open');
	await waitFor(B, () => Carousel.curr, 'guest redraw carousel open');
	await A.evaluate(() => Carousel.curr.cancel());
	await B.evaluate(() => Carousel.curr.cancel());
	await waitFor(A, () => game.roundCount === 1 && game.currPlayer, 'host round 1 started');
	await waitFor(B, () => game.roundCount === 1 && game.currPlayer, 'guest round 1 started');
	assert(await A.evaluate(name => player_me.leader.name === name, leader) &&
		await B.evaluate(name => player_op.leader.name === name, leader), 'both clients show the host with ' + leader);
	return { P: A, O: B, errors };
}

// After the leader: both clients agree, then the match is passed out to the end
async function finishMatch(P, O, errors, tag) {
	await waitFor(P, () => !player_me.leaderAvailable, tag + ': leader used', 30000);
	await waitFor(O, () => !player_op.leaderAvailable && game.currPlayer !== null, tag + ': opponent saw the leader used', 30000);
	await P.waitForTimeout(1500);
	const sides = [await sideOf(P, true), await sideOf(O, false)];
	assert(sides[0].rows === sides[1].rows, tag + ': both clients show the same rows: ' + sides[0].rows);
	assert(sides[0].weather === sides[1].weather, tag + ': both clients show the same weather: ' + (sides[0].weather || '(none)'));
	assert(sides[0].hand === sides[1].hand && sides[0].deck === sides[1].deck, tag + ': both clients agree on hand and deck order');
	const sums = [await P.evaluate(() => mp.checksum()), await O.evaluate(() => mp.checksum())];
	assert(sums[0] === sums[1], tag + ': checksums match after the leader (' + sums[0] + ')');

	for (const page of [P, O]) {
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
	const pEnd = await waitFor(P, () => game.state.val === 100, tag + ': first player reached end screen', 90000);
	const oEnd = await waitFor(O, () => game.state.val === 100, tag + ': second player reached end screen', 90000);
	if (pEnd && oEnd)
		assert(await P.evaluate(() => mp.checksum()) === await O.evaluate(() => mp.checksum()), tag + ': final checksums match');
	assert(errors.length === 0, tag + ': no page errors' + (errors.length ? ':\n  ' + errors.join('\n  ') : ''));
	await P.context().close(); await O.context().close();
}

// Harald: a Berserker on the board, Mardroeme pulled from the deck to the chosen row
async function harald(browser) {
	const { P, O, errors } = await startMatch(browser, LEADERS.harald);
	await setCards(P, O, { remove: ["Berserker", "Mardroeme"], hand: ["Berserker"] });
	assert(!(await P.evaluate(() => player_me.canUseLeader())), 'harald: unusable without a Mardroeme in the deck');
	await setCards(P, O, { deck: ["Mardroeme"] });
	assert(await P.evaluate(() => player_me.canUseLeader()), 'harald: usable with a Mardroeme in the deck');

	await passIfTheirTurn(P, O);
	await waitFor(P, myTurn, 'harald: first player has the turn');
	await playToRow(P, "Berserker", "close");
	await waitFor(P, () => board.getRow(player_me.leader, 'close', player_me).cards.some(c => c.name === "Berserker"), 'harald: Berserker on the close row');
	await passIfTheirTurn(P, O);
	await waitFor(P, myTurn, 'harald: first player has the turn again');
	await useLeader(P);
	await waitFor(P, () => ui.previewCard && ui.previewCard.name === "Mardroeme", 'harald: asked where to put the Mardroeme');
	await P.evaluate(() => ui.selectRow(board.getRow(player_me.leader, 'close', player_me)));
	const transformed = mine => {
		const p = mine ? player_me : player_op;
		const close = board.getRow(p.leader, 'close', p);
		return close.special && close.special.name === "Mardroeme" && close.cards.some(c => c.name === "Transformed Vildkaarl") && !close.cards.some(c => c.name === "Berserker");
	};
	await waitFor(P, transformed, 'harald: Mardroeme on the close row, the Berserker transformed', 30000, true);
	await waitFor(O, transformed, 'harald: opponent sees the same', 30000, false);
	assert(!(await P.evaluate(() => player_me.deck.cards.some(c => c.name === "Mardroeme"))), 'harald: the Mardroeme left the deck');
	await finishMatch(P, O, errors, 'harald');
}

// Arnjolf: a Tight Bond unit on the board, one more copy picked from the deck
async function arnjolf(browser) {
	const { P, O, errors } = await startMatch(browser, LEADERS.arnjolf);
	const warrior = "Clan an Craite Warrior";
	await setCards(P, O, { remove: [warrior], hand: [warrior], deck: [warrior, warrior] });
	assert(!(await P.evaluate(() => player_me.canUseLeader())), 'arnjolf: unusable with no Tight Bond unit on the board');

	await passIfTheirTurn(P, O);
	await waitFor(P, myTurn, 'arnjolf: first player has the turn');
	await playToRow(P, warrior, "close");
	await waitFor(P, n => board.getRow(player_me.leader, 'close', player_me).cards.some(c => c.name === n), 'arnjolf: warrior on the close row', 30000, warrior);
	await passIfTheirTurn(P, O);
	await waitFor(P, myTurn, 'arnjolf: first player has the turn again');
	assert(await P.evaluate(() => player_me.canUseLeader()), 'arnjolf: usable with a warrior on the board and copies in the deck');
	await useLeader(P);
	await waitFor(P, () => Carousel.curr && Carousel.curr.indices.length === 2, 'arnjolf: picker shows the 2 warriors in the deck');
	await P.evaluate(() => { Carousel.curr.select({ stopPropagation() {} }); });
	const bonded = ({ mine, warrior }) => {
		const p = mine ? player_me : player_op;
		return board.getRow(p.leader, 'close', p).cards.filter(c => c.name === warrior).length === 2;
	};
	await waitFor(P, bonded, 'arnjolf: 2 warriors on the close row', 30000, { mine: true, warrior });
	await waitFor(O, bonded, 'arnjolf: opponent sees 2 warriors', 30000, { mine: false, warrior });
	assert(await P.evaluate(n => player_me.deck.cards.filter(c => c.name === n).length === 1, warrior), 'arnjolf: one warrior left in the deck');
	await waitFor(P, n => board.getRow(player_me.leader, 'close', player_me).cards.filter(c => c.name === n).every(c => c.power === 12), 'arnjolf: Tight Bond doubles both warriors to 12', 10000, warrior);
	await finishMatch(P, O, errors, 'arnjolf');
}

// Eist: Skellige Storm from the deck, without a turn spent on anything else
async function eist(browser) {
	const { P, O, errors } = await startMatch(browser, LEADERS.eist);
	await setCards(P, O, { remove: ["Skellige Storm"] });
	assert(!(await P.evaluate(() => player_me.canUseLeader())), 'eist: unusable without a Skellige Storm in the deck');
	await setCards(P, O, { deck: ["Skellige Storm"] });

	await passIfTheirTurn(P, O);
	await waitFor(P, myTurn, 'eist: first player has the turn');
	await useLeader(P);
	const stormy = () => weather.cards.some(c => c.name === "Skellige Storm") &&
		board.row.filter(r => r.type === "ranged" || r.type === "siege").every(r => r.effects.weather) &&
		board.row.filter(r => r.type === "close").every(r => !r.effects.weather);
	await waitFor(P, stormy, 'eist: Skellige Storm hits ranged and siege rows');
	await waitFor(O, stormy, 'eist: opponent sees the storm');
	await finishMatch(P, O, errors, 'eist');
}

// The computer opponent uses each leader through its own (AI) code path
async function ai(browser) {
	const errors = [];
	const page = await (await browser.newContext()).newPage();
	watch(page, errors);
	await page.goto(URL);
	await page.waitForFunction(() => typeof lobby !== 'undefined');
	await page.evaluate(() => document.getElementById('start-game').click());
	await waitFor(page, () => typeof game !== 'undefined' && game.state.val === 10 && Carousel.curr, 'ai: game started');
	await page.evaluate(() => Carousel.curr.cancel());
	await waitFor(page, () => game.roundCount === 1 && game.currPlayer === player_me && !document.getElementsByTagName('main')[0].classList.contains('noclick'), 'ai: our turn', 60000);

	const results = await page.evaluate(async LEADERS => {
		const out = {};
		const mk = n => new Card(card_dict.find(c => c.name === n), player_op);
		const leader = n => mk(n);
		const row = name => board.getRow(player_op.leader, name, player_op);
		const deckAdd = n => player_op.deck.addCard(mk(n));

		let L = leader(LEADERS.harald);
		deckAdd("Mardroeme");
		out.haraldZero = ability_dict.harald_an_craite.weight(L, player_op.controller);
		await row('close').addCard(mk("Berserker"));
		out.haraldWeight = ability_dict.harald_an_craite.weight(L, player_op.controller);
		await ability_dict.harald_an_craite.activated(L);
		out.haraldRow = (row('close').special || {}).name;
		out.haraldTransformed = row('close').cards.some(c => c.name === "Transformed Vildkaarl");

		L = leader(LEADERS.arnjolf);
		const warrior = "Clan an Craite Warrior";
		deckAdd(warrior);
		await row('close').addCard(mk(warrior));
		out.arnjolfWeight = ability_dict.arnjolf.weight(L, player_op.controller);
		await ability_dict.arnjolf.activated(L);
		out.arnjolfWarriors = row('close').cards.filter(c => c.name === warrior).length;

		L = leader(LEADERS.eist);
		deckAdd("Skellige Storm");
		out.eistWeight = ability_dict.eist_tuirseach.weight(L, player_op.controller);
		await ability_dict.eist_tuirseach.activated(L);
		out.eistStorm = weather.cards.some(c => c.name === "Skellige Storm");
		return out;
	}, LEADERS);
	assert(results.haraldZero === 0, 'ai: Harald is worth nothing without a Berserker on the board');
	assert(results.haraldWeight > 0, 'ai: Harald is worth using with a Berserker on the board (' + results.haraldWeight + ')');
	assert(results.haraldRow === "Mardroeme" && results.haraldTransformed, 'ai: Harald puts the Mardroeme on the Berserker row and it transforms');
	assert(results.arnjolfWeight > 0, 'ai: Arnjolf is worth using with a warrior on the board (' + results.arnjolfWeight + ')');
	assert(results.arnjolfWarriors === 2, 'ai: Arnjolf plays a second warrior');
	assert(Number.isFinite(results.eistWeight), 'ai: Eist has a weight (' + results.eistWeight + ')');
	assert(results.eistStorm, 'ai: Eist plays the Skellige Storm');
	assert(errors.length === 0, 'ai: no page errors' + (errors.length ? ':\n  ' + errors.join('\n  ') : ''));
	await page.context().close();
}

// Deck builder: the new leaders are offered for Skellige, with art and translated text
async function deckBuilder(browser) {
	const page = await (await browser.newContext()).newPage();
	await page.goto(URL);
	await page.waitForFunction(() => typeof lobby !== 'undefined');
	const info = await page.evaluate(async LEADERS => {
		dm.loadFactionDeck('skellige');
		const names = dm.leaders.map(l => l.card.name);
		const urls = Object.values(LEADERS).map(n => card_dict.find(c => c.name === n)).flatMap(c => ['lg', 'sm'].map(s => `img/${s}/skellige_${c.filename}.jpg`));
		const ok = await Promise.all(urls.map(u => fetch(u).then(r => r.ok)));
		return { names, imagesOk: ok.every(Boolean) };
	}, LEADERS);
	assert(Object.values(LEADERS).every(n => info.names.includes(n)) && info.names.length === 5, 'deck builder: Skellige offers 5 leaders including the 3 new ones');
	assert(info.imagesOk, 'deck builder: every new leader has its large and small image');
	await page.context().close();

	// the language files only register dictionaries, so they can be read here directly
	const dicts = {};
	global.I18N = { register: (l, d) => { dicts[l] = Object.assign(dicts[l] || {}, d); } };
	const dir = path.join(__dirname, '..', 'lang');
	for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.js')))
		eval(fs.readFileSync(path.join(dir, f), 'utf8'));
	const missing = [];
	for (const [l, d] of Object.entries(dicts)) {
		if (l === 'en') continue;
		for (const k of ['harald_an_craite', 'arnjolf', 'eist_tuirseach'])
			if (!(d.abilities && d.abilities[k] && d.abilities[k].description)) missing.push(l + ':' + k);
		for (const n of Object.values(LEADERS))
			if (!(d.cards && d.cards[n])) missing.push(l + ':' + n);
	}
	assert(Object.keys(dicts).length > 1 && missing.length === 0, 'every language translates the new leaders' + (missing.length ? ': missing ' + missing.join(', ') : ''));
}

(async () => {
	const browser = await chromium.launch();
	await deckBuilder(browser);
	await harald(browser);
	await arnjolf(browser);
	await eist(browser);
	await ai(browser);
	await browser.close();
	console.log(failed ? '\nSKELLIGE LEADERS TEST FAILED' : '\nSKELLIGE LEADERS TEST PASSED');
	process.exit(failed ? 1 : 0);
})();
