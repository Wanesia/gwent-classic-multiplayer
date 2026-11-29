"use strict"

// Plays a recorded match (history.js) back through the real game engine.
//
// Both decks are rebuilt and GameRNG is reset to the recorded seed, so every
// shuffle, coin toss and random effect comes out the same. Human players get a
// ControllerRemote: their choices are fed from the recording through the same
// code paths an online opponent's choices take. The computer opponent plays
// itself again from its seeded stream. After every turn the state checksum is
// compared with the recorded one, so a replay that no longer matches (e.g. one
// recorded before a rules change) stops instead of showing a different match.
//
// The game can't run backwards: going back replays from the start with no
// delays up to the chosen point. The game stops at "gates" for that, before
// every move and on every round's final board (Game.startTurn, Game.endRound).

class ReplaySession {
	constructor(rec, ctl) {
		this.online = rec.online;
		this.oldRedraw = !(rec.rules >= 1); // see REPLAY_RULES
		this.localRole = rec.localRole;
		this.queues = { host: [], guest: [] };
		for (const [role, msg] of rec.log)
			this.queues[role].push(msg);
		this.sums = rec.sums;
		this.turn = 0; // moves played so far
		this.ctl = ctl;
		this.result = null;
	}

	// The next recorded choice of that player. When the recording runs out (an
	// abandoned match) the replay ends there.
	next(role, types) {
		if (this.result)
			return new Promise(() => {});
		const m = this.queues[role].shift();
		if (!m) {
			this.finish("ended");
			return new Promise(() => {});
		}
		if (!types.includes(m.t)) {
			this.diverged();
			return new Promise(() => {});
		}
		return Promise.resolve(m);
	}

	// Every move ends here, so the move counter steps as each one finishes
	checkSum(h) {
		const want = this.sums[this.turn++];
		if (this.ctl.session === this)
			this.ctl.update();
		return want === undefined || want === h;
	}

	gate(kind) {
		return this.ctl.gate(this, kind);
	}

	diverged() {
		this.finish("diverged");
	}

	finish(result) {
		if (this.result)
			return;
		this.result = result;
		this.ctl.ended(this, result);
	}
}

const Replay = {
	session: null,
	rec: null,
	speed: 1,        // playback speed chosen by the viewer (2 = twice as fast)
	paused: false,
	target: null,    // where a seek stops: {turn: n} or {roundEnd: r}
	at: null,        // the last gate reached: {kind, turn, round}
	result: null,    // how the current run ended, null while it plays
	resume: null,    // releases a paused gate
	onEnd: null,     // run(): resolves when the replay ends
	listener: null,  // the controls redraw on every change
	beforeSeek: null, // the controls freeze the board before a seek
	playAfterSeek: false, // a restart plays on from the first move

	// Plays a recording to the end without controls (tests). speed is the
	// delay factor: 0.02 runs fifty times faster. Resolves with how it ended:
	// "done" (the match played out), "ended" (the recording stops early) or
	// "diverged".
	run(rec, { speed = 1 } = {}) {
		return new Promise(resolve => {
			this.speed = 1 / speed;
			this.paused = false;
			if (!this.start(rec))
				return resolve({ result: "diverged", turns: 0 });
			this.onEnd = resolve;
		});
	},

	// Starts a recording from its beginning. With a target it runs there with
	// no delays and pauses.
	start(rec, target = null) {
		const decks = { host: MatchHistory.deckFromRecord(rec.decks.host), guest: MatchHistory.deckFromRecord(rec.decks.guest) };
		if (!decks.host || !decks.guest)
			return false;
		game.reset(); // also detaches a replay already running
		this.rec = rec;
		this.target = target;
		this.at = null;
		this.result = null;
		const session = new ReplaySession(rec, this);
		this.session = session;
		mp.replay = session;
		GameSpeed.factor = target ? 0 : this.factor();
		GameRNG.reset(rec.seed);
		const opRole = mp.otherRole(rec.localRole);
		const names = rec.online ? [PlayerName.mine(rec.meName), PlayerName.label(rec.opName)] : [I18N.t("game.player1"), I18N.t("game.player2")];
		player_me = new Player(0, names[0], decks[rec.localRole]);
		player_op = new Player(1, names[1], decks[opRole], rec.aiRole !== opRole);
		if (rec.online) {
			player_me.setPic(PlayerPic.clean(rec.mePic));
			player_op.setPic(PlayerPic.shown(rec.opPic));
		}
		player_me.controller = new ControllerRemote(player_me);
		dm.elem.classList.add("hide");
		game.endScreen.classList.add("hide");
		game.startGame();
		this.update();
		return true;
	},

	factor() {
		return 1 / this.speed;
	},

	// Called by the game before every move and on every round's final board
	async gate(session, kind) {
		if (session !== this.session)
			return;
		this.at = { kind, turn: session.turn, round: game.roundCount };
		if (this.target && this.reached(this.target, kind, session)) {
			this.target = null;
			this.paused = !this.playAfterSeek;
			this.playAfterSeek = false;
			GameSpeed.factor = this.factor();
		}
		this.update();
		while (this.paused && !this.target && session === this.session)
			await new Promise(r => this.resume = r);
	},

	reached(t, kind, session) {
		if (t.turn !== undefined)
			return kind === "turn" && session.turn >= t.turn;
		return kind === "roundEnd" && game.roundCount >= t.roundEnd;
	},

	ended(session, result) {
		if (session !== this.session)
			return;
		this.result = result;
		this.target = null;
		this.playAfterSeek = false;
		GameSpeed.factor = this.factor();
		this.update();
		const done = this.onEnd;
		this.onEnd = null;
		if (done)
			done({ result, turns: session.turn });
	},

	release() {
		const r = this.resume;
		this.resume = null;
		if (r)
			r();
	},

	update() {
		if (this.listener)
			this.listener();
	},

	// ---- controls ----

	turn() {
		return this.session ? this.session.turn : 0;
	},

	turns() {
		return this.rec ? this.rec.sums.length : 0;
	},

	seeking() {
		return !!this.target;
	},

	play() {
		if (this.result)
			return this.restart();
		this.paused = false;
		this.update();
		this.release();
	},

	pause() {
		this.paused = true;
		this.update();
	},

	toggle() {
		this.paused || this.result ? this.play() : this.pause();
	},

	// From the first move, playing; reached like a seek, so it's as smooth
	restart() {
		this.playAfterSeek = true;
		this.seek({ turn: 0 });
	},

	setSpeed(speed) {
		this.speed = speed;
		if (!this.target)
			GameSpeed.factor = this.factor();
		this.update();
	},

	// Goes to a point and pauses there: onwards from here when it lies ahead,
	// otherwise replayed from the start
	seek(target) {
		if (!this.rec)
			return;
		if (this.beforeSeek)
			this.beforeSeek();
		if (!this.result && this.ahead(target)) {
			this.target = target;
			GameSpeed.factor = 0;
			this.update();
			this.release();
		} else {
			this.start(this.rec, target);
		}
	},

	ahead(t) {
		const at = this.at;
		if (t.turn !== undefined)
			return t.turn > this.turn() || (t.turn === this.turn() && !(at && at.kind === "turn" && at.turn === t.turn));
		return t.roundEnd > game.roundCount || (t.roundEnd === game.roundCount && !(at && at.kind === "roundEnd" && at.round === t.roundEnd));
	},

	nextTurn() {
		this.seek({ turn: this.turn() + 1 });
	},

	prevTurn() {
		this.seek({ turn: Math.max(0, this.turn() - 1) });
	},

	// To the end of this round, or of the next one when already there
	nextRound() {
		const r = Math.max(1, game.roundCount);
		const atEnd = this.at && this.at.kind === "roundEnd" && this.at.round === r;
		this.seek({ roundEnd: atEnd ? r + 1 : r });
	},

	// To the end of the previous round, or the first move
	prevRound() {
		const r = game.roundCount;
		this.seek(r > 1 ? { roundEnd: r - 1 } : { turn: 0 });
	},

	// Leaves the replay and returns to the deck builder
	stop() {
		if (!this.session)
			return;
		if (game.state !== GameState.CUSTOMIZE)
			game.returnToCustomization();
		this.detach();
	},

	// Any new game (rematch, new game, customize) ends the replay first, so it
	// is played and recorded as a normal match
	detach() {
		if (!this.session)
			return;
		const session = this.session;
		this.session = null;
		mp.replay = null;
		GameSpeed.factor = 1;
		this.release();
		session.finish("stopped");
		const done = this.onEnd;
		this.onEnd = null;
		if (done)
			done({ result: "stopped", turns: session.turn });
		if (player_me && player_me.controller instanceof ControllerRemote)
			player_me.controller = new Controller();
	},
};

// The controls shown on the right of the board while a replay plays
const ReplayUI = {
	SPEEDS: [0.5, 1, 2, 4],
	ICONS: {
		restart: "M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z",
		prevRound: "M11 18V6l-8.5 6 8.5 6zm.5-6l8.5 6V6l-8.5 6z",
		prevTurn: "M6 6h2v12H6zm3.5 6l8.5 6V6z",
		play: "M8 5v14l11-7z",
		pause: "M6 19h4V5H6v14zm8-14v14h4V5h-4z",
		nextTurn: "M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z",
		nextRound: "M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z",
		download: "M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z",
		minimize: "M6 19h12v2H6z",
		expand: "M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z",
		grip: "M11 18c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2zm-2-8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm6 4c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z",
		hand: "M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z",
		picks: "M9 11.24V7.5C9 6.12 10.12 5 11.5 5S14 6.12 14 7.5v3.74c1.21-.81 2-2.18 2-3.74C16 5.01 13.99 3 11.5 3S7 5.01 7 7.5c0 1.56.79 2.93 2 3.74zm9.84 4.63l-4.54-2.26c-.17-.07-.35-.11-.54-.11H13v-6c0-.83-.67-1.5-1.5-1.5S10 6.67 10 7.5v10.74l-3.43-.72c-.08-.01-.15-.03-.24-.03-.31 0-.59.13-.79.33l-.79.8 4.94 4.94c.27.27.65.44 1.06.44h6.79c.75 0 1.33-.55 1.44-1.28l.75-5.27c.01-.07.02-.14.02-.2 0-.62-.38-1.16-.91-1.38z",
	},

	// What the viewer chose to see beyond what the match showed them: the
	// opponent's hand, and every card choice as it's made (redraws, revives...)
	showHand: false,
	showPicks: true,

	init() {
		this.bar = document.getElementById("replay-bar");
		this.label = this.bar.querySelector(".rp-label");
		this.status = this.bar.querySelector(".rp-status");
		this.buttons = {};
		const controls = this.bar.querySelector(".rp-controls");
		for (const name of ["restart", "prevRound", "prevTurn", "toggle", "nextTurn", "nextRound"]) {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "rp-btn rp-" + name;
			b.append(this.icon(name === "toggle" ? "pause" : name));
			b.addEventListener("click", () => Replay[name]());
			controls.append(b);
			this.buttons[name] = b;
		}
		const speeds = this.bar.querySelector(".rp-speeds");
		this.speedButtons = this.SPEEDS.map(s => {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "rp-speed";
			b.textContent = String(s).replace(".", I18N.t("replay.decimal")) + "×";
			b.addEventListener("click", () => Replay.setSpeed(s));
			speeds.append(b);
			return b;
		});
		this.bar.querySelector(".rp-exit").addEventListener("click", () => this.exit());
		this.bar.querySelector(".rp-grip").append(this.icon("grip"));
		this.sizeButton = this.bar.querySelector(".rp-size");
		this.sizeButton.addEventListener("click", () => this.setMini(!this.mini));
		Replay.listener = () => this.render();
		Replay.beforeSeek = () => this.freeze();

		// Where the viewer left the controls, whether folded up, what they reveal
		let saved = null;
		try { saved = JSON.parse(safeStorage.get("gc-replay-bar")); } catch (e) {}
		this.mini = !!(saved && saved.mini);
		this.pos = saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) ? { x: saved.x, y: saved.y } : null;
		this.showHand = !!(saved && saved.hand);
		this.showPicks = !(saved && saved.picks === false);
		this.initDrag();
		this.initReveal();
	},

	// ---- a still board while skipping ----

	// Skipping plays every move at once, which flashes and jumps. A copy of
	// the board as it is now stays on top meanwhile, then fades into the new
	// position. The copy comes after <main> in the page, so lookups by id and
	// tag still find the real board.
	freeze() {
		this.hidePick();
		this.handJumped = true;
		if (this.frozen || !this.isOpen())
			return; // a seek during a seek keeps the first picture
		const board = document.querySelector("main");
		const still = board.cloneNode(true);
		still.classList.add("replay-still");
		still.setAttribute("aria-hidden", "true");
		board.after(still);
		this.frozen = still;
		// the corner buttons live outside the board: keep them above the copy,
		// unless the results cover them anyway
		document.body.classList.toggle("replay-still-icons", game.endScreen.classList.contains("hide"));
	},

	thaw(now = false) {
		const still = this.frozen;
		if (!still)
			return;
		this.frozen = null;
		const done = () => {
			still.remove();
			if (!this.frozen)
				document.body.classList.remove("replay-still-icons");
		};
		if (now)
			return done();
		requestAnimationFrame(() => {
			still.classList.add("replay-still-out");
			setTimeout(done, 350);
		});
	},

	// ---- folding and moving the controls ----

	setMini(mini) {
		this.mini = mini;
		this.render();
		this.keepInside();
		this.save();
	},

	save() {
		safeStorage.set("gc-replay-bar", JSON.stringify({ mini: this.mini, hand: this.showHand, picks: this.showPicks, ...(this.pos || {}) }));
	},

	// Press anywhere but a button and drag; the controls stay on the board
	initDrag() {
		const bar = this.bar;
		bar.addEventListener("pointerdown", e => {
			if (e.button !== 0 || e.target.closest("button"))
				return;
			const box = bar.getBoundingClientRect();
			this.drag = { id: e.pointerId, dx: e.clientX - box.left, dy: e.clientY - box.top };
			bar.setPointerCapture(e.pointerId);
			bar.classList.add("rp-dragging");
			e.preventDefault();
		});
		bar.addEventListener("pointermove", e => {
			if (this.drag && e.pointerId === this.drag.id)
				this.place(e.clientX - this.drag.dx, e.clientY - this.drag.dy);
		});
		const end = e => {
			if (!this.drag || e.pointerId !== this.drag.id)
				return;
			this.drag = null;
			bar.classList.remove("rp-dragging");
			this.save();
		};
		bar.addEventListener("pointerup", end);
		bar.addEventListener("pointercancel", end);
		window.addEventListener("resize", () => this.keepInside());
	},

	// Puts the top-left corner at a screen point, kept on the board. Stored as
	// a fraction of the board, so it holds when the window is resized.
	place(left, top) {
		const area = document.querySelector("main").getBoundingClientRect();
		const box = this.bar.getBoundingClientRect();
		const x = Math.min(Math.max(left, area.left), area.right - box.width);
		const y = Math.min(Math.max(top, area.top), area.bottom - box.height);
		this.pos = { x: (x - area.left) / area.width, y: (y - area.top) / area.height };
		this.applyPos();
	},

	// The board is 100vw wide and 1080/1920 of that high, scaled or not
	applyPos() {
		const s = this.bar.style;
		if (!this.pos) {
			s.left = s.top = s.right = "";
			return;
		}
		s.left = (this.pos.x * 100) + "vw";
		s.top = "calc(" + (this.pos.y * 100) + "vw * 1080 / 1920)";
		s.right = "auto";
	},

	// After folding, unfolding or a resize the box may stick out: pull it back
	keepInside() {
		if (!this.isOpen() || !this.pos)
			return;
		const box = this.bar.getBoundingClientRect();
		this.place(box.left, box.top);
	},

	// ---- revealing what the match didn't show ----

	// Both only look at the game: nothing here changes a card, draws a random
	// number or alters the order of events, so a replay plays out the same
	// with them on or off.
	initReveal() {
		const chips = { hand: this.bar.querySelector(".rp-show-hand"), picks: this.bar.querySelector(".rp-show-picks") };
		for (const [name, b] of Object.entries(chips))
			b.prepend(this.icon(name));
		chips.hand.addEventListener("click", () => this.setShowHand(!this.showHand));
		chips.picks.addEventListener("click", () => this.setShowPicks(!this.showPicks));
		this.chips = chips;

		const hand = this.bar.querySelector(".rp-hand");
		this.hand = {
			box: hand,
			cards: hand.querySelector(".rp-hand-cards"),
			shield: hand.querySelector(".rp-hand-shield"),
			name: hand.querySelector(".rp-hand-name"),
			count: hand.querySelector(".rp-hand-count"),
			empty: hand.querySelector(".rp-hand-empty"),
			zoom: hand.querySelector(".rp-hand-zoom"),
			elems: new Map(), // Card -> its picture here
		};
		// The board rewrites the opponent's card count on every change to
		// their hand: the cue to redraw it here, as it happens
		new MutationObserver(() => this.queueHand())
			.observe(document.getElementById("hand-count-op"), { childList: true, characterData: true, subtree: true });

		const pick = document.getElementById("replay-pick");
		this.pick = {
			elem: pick,
			who: pick.querySelector(".rpk-who"),
			what: pick.querySelector(".rpk-what"),
			pips: pick.querySelector(".rpk-pips"),
			slots: [...pick.querySelectorAll(".rpk-slot")],
			desc: pick.querySelector(".card-description"),
		};
		this.pickLock = Promise.resolve();
		this.pickToken = 0;
	},

	setShowHand(on) {
		this.showHand = on;
		this.handJumped = true; // no glow on cards that were there all along
		this.render();
		this.renderHand();
		this.save();
	},

	setShowPicks(on) {
		this.showPicks = on;
		if (!on)
			this.hidePick();
		this.render();
		this.save();
	},

	renderChips() {
		for (const [name, on] of [["hand", this.showHand], ["picks", this.showPicks]]) {
			this.chips[name].classList.toggle("active", on);
			this.chips[name].setAttribute("aria-pressed", String(on));
		}
	},

	// ---- the opponent's hand ----

	// Redrawn once a frame at most. Not while skipping ahead: the hand shows
	// where the skip lands, once it's there.
	queueHand() {
		if (!this.isOpen())
			return;
		if (Replay.seeking()) {
			this.handJumped = true;
			return;
		}
		if (this.handQueued)
			return;
		this.handQueued = true;
		requestAnimationFrame(() => {
			this.handQueued = false;
			this.renderHand();
		});
	},

	renderHand() {
		const h = this.hand;
		const on = this.showHand && this.isOpen() && !!Replay.session && !!player_op;
		h.box.classList.toggle("hide", !on);
		if (!on) {
			h.elems.clear();
			h.cards.replaceChildren();
			this.zoom(null);
			return;
		}
		// New cards glow, unless the hand was just jumped to
		const glow = !this.handJumped;
		this.handJumped = false;
		const cards = [...player_op.hand.cards].sort(Card.compare);
		const elems = new Map();
		for (const card of cards) {
			let el = h.elems.get(card);
			if (!el) {
				el = this.handCard(card);
				el.classList.toggle("rp-new", glow);
			}
			elems.set(card, el);
		}
		h.elems = elems;
		// Moving a card's picture restarts its glow: only reorder on a change
		const want = [...elems.values()];
		if (want.length !== h.cards.children.length || want.some((el, i) => h.cards.children[i] !== el))
			h.cards.replaceChildren(...want);
		if (h.hover && !elems.has(h.hover))
			this.zoom(null); // the card under the mouse was just played
		h.name.textContent = player_op.name;
		h.shield.style.backgroundImage = iconURL("deck_shield_" + player_op.deck_data.faction);
		h.count.textContent = cards.length;
		h.empty.classList.toggle("hide", cards.length > 0);
		this.keepInside();
	},

	// The board's picture of the card, copied without its click handlers
	handCard(card) {
		const slot = document.createElement("div");
		slot.className = "rp-hand-card";
		const pic = Card.prototype.createCardElem(card).cloneNode(true);
		pic.removeAttribute("data-title"); // the enlarged card says it all
		slot.append(pic);
		slot.addEventListener("mouseenter", () => this.zoom(card, slot));
		slot.addEventListener("mouseleave", () => this.zoom(null));
		slot.addEventListener("animationend", () => slot.classList.remove("rp-new"));
		return slot;
	},

	// The card under the mouse, enlarged beside the controls: on their left,
	// or on their right when they were dragged to the left edge
	zoom(card, slot) {
		const h = this.hand;
		h.hover = card;
		if (!card) {
			h.zoom.classList.add("hide");
			return;
		}
		h.zoom.style.backgroundImage = largeURL(card.faction + "_" + card.filename);
		h.zoom.classList.remove("hide");
		const bar = this.bar.getBoundingClientRect();
		const area = document.querySelector("main").getBoundingClientRect();
		const scale = bar.width / this.bar.offsetWidth || 1; // the board may be scaled to fit
		const w = h.zoom.offsetWidth, ht = h.zoom.offsetHeight;
		h.zoom.classList.toggle("rp-zoom-right", bar.left - area.left < (w + 12) * scale);
		const s = slot.getBoundingClientRect();
		const box = h.box.getBoundingClientRect();
		const top = ((s.top + s.height / 2) - box.top) / scale - ht / 2;
		const min = (area.top - box.top) / scale + 4, max = (area.bottom - box.top) / scale - ht - 4;
		h.zoom.style.top = Math.max(min, Math.min(max, top)) + "px";
	},

	// ---- card choices ----

	// A recorded choice of a card (gwent.js, UI.queueSyncedCarousel): the
	// redraw, a medic's revive, a leader taking a card... Shown the way the
	// player saw it, the picked card in the middle of a carousel, before
	// apply() makes the pick. Only waits: the pick and its order are the
	// recorded ones. Never resolves when the replay was restarted meanwhile.
	async showPick(o, apply) {
		const session = Replay.session;
		if (!this.isOpen() || !this.showPicks || Replay.seeking() || !session)
			return apply();
		// One at a time: online, both players redraw at once
		const prev = this.pickLock;
		let unlock;
		this.pickLock = new Promise(r => unlock = r);
		let applied = false;
		try {
			await prev;
			if (this.showPicks && !Replay.seeking() && Replay.session === session)
				applied = await this.playPick(o, apply, session);
		} finally {
			unlock();
		}
		if (Replay.session !== session)
			return abandon();
		if (!applied)
			await apply();
	},

	// The carousel's moments: the choice, the card leaving, for a redraw the
	// card that replaced it. Resolves whether it made the pick itself.
	async playPick(o, apply, session) {
		const p = this.pick;
		// cut short by a seek or the choices turned off (the game goes on), or
		// by a restart (this game is over)
		const cut = async ms => !(await this.pickWait(session, ms)) || Replay.seeking() || !this.showPicks;
		this.fillPick(o);
		const token = ++this.pickToken;
		p.elem.classList.remove("hide", "rpk-out");
		if (await cut(1300))
			return this.hidePick(), false;
		// the picked card leaves: redrawn and discarded cards drop away, taken ones lift
		const away = o.redraw || o.container === o.chooser.hand;
		p.slots[2].classList.add(away ? "rpk-drop" : "rpk-lift");
		if (await cut(450))
			return this.hidePick(), false;
		let applied = false;
		if (o.redraw) {
			// A redraw is a swap with the deck: the card that came in shows
			// where the old one was. Made here, under the lock, so the other
			// player's redraw waits for it.
			const before = new Set(o.container.cards);
			await apply();
			applied = true;
			const drawn = o.container.cards.find(c => !before.has(c));
			if (drawn && Replay.session === session && !Replay.seeking()) {
				const slot = p.slots[2];
				slot.classList.remove("rpk-drop");
				this.fillSlot(slot, drawn, this.hidden(o));
				slot.classList.add("rpk-drawn");
				this.describe(drawn, this.hidden(o));
				if (await cut(800))
					return this.hidePick(), applied;
			}
		}
		// fades out while the game goes on, unless the next choice comes first
		p.elem.classList.add("rpk-out");
		setTimeout(() => {
			if (token === this.pickToken)
				this.hidePick();
		}, 250);
		return applied;
	},

	// The opponent's hand and deck are hidden unless the viewer reveals them:
	// a choice made there then shows only card backs
	hidden(o) {
		return o.chooser === player_op && !this.showHand && (o.container === o.chooser.hand || o.container === o.chooser.deck);
	},

	fillPick(o) {
		const p = this.pick;
		const c = o.container, chooser = o.chooser;
		const what = o.redraw ? "pickRedraw" : c === chooser.hand ? "pickDiscard" : c === chooser.deck ? "pickDeck"
			: c === chooser.grave ? "pickGrave" : "pickGraveOp";
		p.elem.style.setProperty("--rpk-t", 1 / Replay.speed);
		p.who.textContent = chooser.name;
		p.who.classList.toggle("rpk-op", chooser === player_op);
		p.what.textContent = I18N.t("replay." + what);
		p.pips.replaceChildren(...(o.count > 1 ? Array.from({ length: o.count }, (_, i) => {
			const pip = document.createElement("span");
			pip.classList.toggle("used", i < o.pick);
			return pip;
		}) : []));
		// the cards the player could choose from, sorted as their carousel was
		const cards = c.cards.filter(card => !o.predicate || o.predicate(card)).sort(Card.compare);
		const at = cards.indexOf(c.cards[o.index]);
		const hidden = this.hidden(o);
		p.slots.forEach((slot, i) => {
			slot.className = "rpk-slot" + (i === 2 ? " rpk-center" : "");
			this.fillSlot(slot, cards[at + i - 2], hidden);
		});
		this.describe(cards[at], hidden);
	},

	fillSlot(slot, card, hidden) {
		slot.classList.toggle("rpk-empty", !card);
		slot.style.backgroundImage = !card ? "" : hidden ? iconURL("deck_back_" + card.holder.deck_data.faction, "jpg")
			: largeURL(card.faction + "_" + card.filename);
	},

	describe(card, hidden) {
		const desc = this.pick.desc;
		if (!card || hidden)
			return desc.classList.add("hide");
		ui.setDescription(card, desc);
	},

	hidePick() {
		if (this.pick)
			this.pick.elem.classList.add("hide");
	},

	// Waits ms of game time (shorter at a higher speed), and on while paused.
	// A seek or turning the choices off cuts it short. False when the replay
	// was restarted or left.
	async pickWait(session, ms) {
		let left = ms;
		while (Replay.session === session && !Replay.target && this.showPicks && (left > 0 || Replay.paused)) {
			await new Promise(r => setTimeout(r, 50));
			if (!Replay.paused)
				left -= 50 * Replay.speed;
		}
		return Replay.session === session;
	},

	icon(name) {
		const ns = "http://www.w3.org/2000/svg";
		const svg = document.createElementNS(ns, "svg");
		svg.setAttribute("viewBox", "0 0 24 24");
		const path = document.createElementNS(ns, "path");
		path.setAttribute("d", this.ICONS[name]);
		svg.append(path);
		return svg;
	},

	isOpen() {
		return !!this.bar && !this.bar.classList.contains("hide");
	},

	// Starts watching a recorded match from the main menu
	open(rec) {
		Replay.speed = 1;
		Replay.paused = false;
		lobby.elem.classList.add("hide");
		ui.toggleSettings.forEach(e => e.classList.remove("lobby-menu"));
		this.handJumped = true; // the opening hand comes in at once
		if (!Replay.start(rec)) {
			lobby.showMenu();
			return false;
		}
		this.bar.classList.remove("hide");
		this.applyPos();
		this.render();
		this.keepInside();
		return true;
	},

	// Back to the main menu, with the match history open again
	exit() {
		const open = this.isOpen();
		this.bar.classList.add("hide");
		document.body.classList.remove("replay-seeking");
		this.thaw(true);
		this.hidePick();
		Replay.stop();
		this.renderHand();
		if (open) {
			lobby.showMenu();
			HistoryUI.open();
		}
	},

	render() {
		if (!this.bar)
			return;
		const r = Replay;
		const round = Math.max(1, game.roundCount);
		const part = (cls, text) => { const e = document.createElement("span"); e.className = cls; e.textContent = text; return e; };
		this.label.replaceChildren(
			part("rp-round", I18N.t("replay.labelRound", { round })),
			part("rp-move", I18N.t("replay.labelMove", { turn: r.turn(), turns: r.turns() })));
		const playing = !r.paused && !r.result;
		const toggle = this.buttons.toggle;
		toggle.replaceChildren(this.icon(playing ? "pause" : "play"));
		const titles = { restart: "replay.restart", prevRound: "replay.prevRound", prevTurn: "replay.prevTurn",
			toggle: playing ? "replay.pause" : "replay.play", nextTurn: "replay.nextTurn", nextRound: "replay.nextRound" };
		for (const [name, key] of Object.entries(titles))
			this.buttons[name].setAttribute("data-title", I18N.t(key));
		this.buttons.nextTurn.disabled = this.buttons.nextRound.disabled = !!r.result;
		this.speedButtons.forEach((b, i) => b.classList.toggle("active", this.SPEEDS[i] === r.speed));
		this.bar.classList.toggle("rp-mini", this.mini);
		this.sizeButton.replaceChildren(this.icon(this.mini ? "expand" : "minimize"));
		this.sizeButton.setAttribute("data-title", I18N.t(this.mini ? "replay.expand" : "replay.minimize"));
		const status = { done: "replay.done", ended: "replay.ended", diverged: "replay.diverged" }[r.result];
		this.status.textContent = status ? I18N.t(status) : "";
		this.status.classList.toggle("hide", !status);
		this.renderChips();
		this.queueHand();
		// no transitions to wait for while skipping
		document.body.classList.toggle("replay-seeking", r.seeking() && this.isOpen());
		if (!r.seeking())
			this.thaw();
	},

	// Space: play/pause. Arrows: moves, with Shift: rounds. M: fold the
	// controls. O: the opponent's hand. C: card choices. Escape: leave.
	onKey(k, e) {
		switch (k) {
			case " ": Replay.toggle(); return true;
			case "ArrowLeft": e.shiftKey ? Replay.prevRound() : Replay.prevTurn(); return true;
			case "ArrowRight": if (!Replay.result) e.shiftKey ? Replay.nextRound() : Replay.nextTurn(); return true;
			case "Escape": case "Backspace": this.exit(); return true;
			case "m": this.setMini(!this.mini); return true;
			case "o":
				// folded controls hide the hand: unfold them to show it
				if (!this.showHand && this.mini)
					this.setMini(false);
				this.setShowHand(!this.showHand);
				return true;
			case "c": this.setShowPicks(!this.showPicks); return true;
		}
		return false;
	},
};

ReplayUI.init();
