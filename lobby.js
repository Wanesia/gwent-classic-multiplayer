"use strict"

// Pre-game menu and online lobby. Shows the mode choice (Vs Computer /
// Vs Player) on startup, handles room create/join against the relay server,
// and runs the ready-up phase in the deck builder before handing the match
// off to the multiplayer session (mp in netplay.js).
//
// Match start is host-driven to avoid ready/unready races: when the host sees
// both players ready it sends lobby-start with the RNG seed; the guest acks
// and starts, and the host starts on the ack.
class Lobby {
	constructor() {
		this.elem = document.getElementById("lobby");
		this.statusElem = document.getElementById("mp-status");
		this.statusText = document.getElementById("mp-opponent-state");
		this.startButton = document.getElementById("start-game");
		this.codeElem = document.getElementById("room-code");
		this.copyHint = document.getElementById("copy-hint");
		this.createStatus = document.getElementById("create-status");
		this.searchStatus = document.getElementById("search-status");
		this.searchHint = document.getElementById("search-hint");
		this.joinError = document.getElementById("join-error");
		this.joinInput = document.getElementById("join-code");
		this.joinSubtitle = document.getElementById("join-subtitle");
		this.helpElem = document.getElementById("lobby-help");

		this.inMultiplayer = false;
		this.localReady = false;
		this.remoteReady = false;
		this.remoteCustomizing = false;
		this.starting = false;
		this.remoteDeckRaw = null;
		this.pendingSeed = null;
		this.leaveAfterNotice = null; // set when the results stay up after a disconnect notice: leaving them goes to the menu
		this.peerChat = false;
		this.peerAfk = false; // opponent's client answers AFK pass requests
		this.peerChatQuick = false; // opponent's chat settings
		this.peerChatText = false;
		this.peerName = ""; // the opponent's own name, "" if they gave none
		this.peerPic = ""; // the opponent's portrait id, "" if they picked none
		this.sentName = ""; // our name and portrait as the opponent got them
		this.sentPic = "";
		this.sentChat = null; // our settings as the opponent last heard them
		this.sentDeck = null; // our deck as the opponent last got it
		this.issuedSeeds = new Set(); // every seed offered since the last match started
		this.attempt = 0; // bumped by Back so a still-pending create/join/search is dropped
		this.searchHintTimer = null;
		this.searchHintDelay = 75000; // "no one's around" fallback while searching

		document.getElementById("split-computer").addEventListener("click", () => this.startSinglePlayer());
		document.getElementById("split-player").addEventListener("click", () => { Net.trackEvent("mode-mp"); this.showView("lobby-mp"); });
		document.getElementById("lobby-quick-button").addEventListener("click", () => this.findOpponent());
		document.getElementById("lobby-create-button").addEventListener("click", () => this.createGame());
		document.getElementById("lobby-join-button").addEventListener("click", () => this.showJoin());
		document.getElementById("join-button").addEventListener("click", () => this.joinGame());
		document.getElementById("lobby-return").addEventListener("click", () => this.returnToMenu());
		this.codeElem.addEventListener("click", () => this.copyCode());
		document.getElementById("lobby-help-report").addEventListener("click", e => {
			e.preventDefault();
			ui.feedbackModal.classList.remove("hide");
		});
		this.joinInput.addEventListener("keydown", e => {
			if (e.key === "Enter")
				this.joinGame();
		});
		this.joinInput.addEventListener("input", () => {
			if (this.joinInput.value.trim().length === 5)
				this.joinGame();
		});
		[...this.elem.getElementsByClassName("lobby-back")].forEach(b =>
			b.addEventListener("click", () => this.goBack(b.getAttribute("data-target"))));
		addMouseEnterSFXBySelector(".mp-option");
		addMouseEnterSFXBySelector(".split-panel");

		Net.onPeerJoined = () => {
			this.enterDeckSetup();
			MatchAlert.fire();
		};
		Net.onPeerLeft = reason => this.handlePeerLeft(reason);
		EventManager.customizationOpened.bind(() => this.onCustomizationOpened());
	}

	showView(id) {
		this.helpElem.classList.add("hide");
		[...this.elem.getElementsByClassName("lobby-view")].forEach(v =>
			v.classList.toggle("hide", v.id !== id));
	}

	showMenu() {
		this.elem.classList.remove("hide");
		this.showView("lobby-mode");
		ui.toggleSettings.forEach(e => e.classList.add('lobby-menu'));
	}

	goBack(target) {
		this.attempt++;
		this.stopSearchExtras();
		if (Net.code)
			Net.leave(); // cancel a room we created and are waiting in
		this.showView(target || "lobby-mode");
	}

	startSinglePlayer() {
		Net.trackEvent("mode-sp");
		AudioManager.playSFX("menu_opening");
		this.statusText.textContent = I18N.t("lobby.vsComputer");
		this.statusElem.classList.remove("hide");
		this.elem.classList.add("hide");
		ui.toggleSettings.forEach(e => e.classList.remove('lobby-menu'));
	}

	returnToMenu() {
		AudioManager.playSFX("menu_opening");
		if (this.inMultiplayer) {
			Net.leave();
			this.exitMultiplayer();
		} else {
			this.statusElem.classList.add("hide");
			this.showMenu();
		}
	}

	showJoin() {
		this.joinError.textContent = "";
		this.joinInput.value = "";
		this.showView("lobby-join");
		this.joinInput.focus();
		this._joinReady = false;
		requestAnimationFrame(() => this._joinReady = true);
	}

	// Quick match
	async findOpponent() {
		this.matchMode = "quick"; // recorded in the match history
		Net.trackEvent("mode-qm");
		this.showView("lobby-search");
		this.searchHint.textContent = I18N.t("lobby.searchHintDefault");
		this.searchStatus.textContent = I18N.t("lobby.connecting");
		this.searchStatus.classList.remove("is-waiting");
		const attempt = ++this.attempt;
		try {
			await Net.connect();
			if (this.abandoned(attempt))
				return;
			await Net.quickMatch();
			if (this.abandoned(attempt))
				return;
			if (Net.role === "guest") {
				this.enterDeckSetup(); // paired at once: nothing to alert about
			} else {
				this.searchStatus.textContent = I18N.t("lobby.searching");
				this.searchStatus.classList.add("is-waiting");
				this.searchHintTimer = setTimeout(() => {
					this.searchHint.textContent = I18N.t("lobby.searchNoOne");
				}, this.searchHintDelay);
			}
		} catch (e) {
			if (attempt !== this.attempt)
				return;
			this.stopSearchExtras();
			this.showError(this.searchStatus, e.message);
			this.searchStatus.classList.remove("is-waiting");
		}
	}

	stopSearchExtras() {
		clearTimeout(this.searchHintTimer);
		this.searchHintTimer = null;
	}

	async createGame() {
		this.matchMode = "friend"; // recorded in the match history
		this.showView("lobby-create");
		this.codeElem.textContent = "·····";
		this.copyHint.textContent = "";
		this.createStatus.textContent = I18N.t("lobby.connecting");
		this.createStatus.classList.remove("is-waiting");
		const attempt = ++this.attempt;
		try {
			await Net.connect();
			if (this.abandoned(attempt))
				return;
			const code = await Net.createRoom();
			if (this.abandoned(attempt))
				return;
			this.codeElem.textContent = code;
			this.copyHint.textContent = I18N.t("lobby.clickToCopy");
			this.createStatus.textContent = I18N.t("lobby.waitingOpponent");
			this.createStatus.classList.add("is-waiting");
		} catch (e) {
			if (attempt !== this.attempt)
				return;
			this.showError(this.createStatus, e.message);
			this.createStatus.classList.remove("is-waiting");
		}
	}

	async joinGame() {
		this.matchMode = "friend"; // recorded in the match history
		const code = this.joinInput.value.trim().toUpperCase();
		if (code.length === 0) {
			if (this._joinReady) {
				this.joinSubtitle.classList.remove("shake");
				void this.joinSubtitle.offsetWidth;
				this.joinSubtitle.classList.add("shake");
			}
			return;
		}
		this.joinError.textContent = "";
		this.helpElem.classList.add("hide");
		const attempt = ++this.attempt;
		try {
			await Net.connect();
			if (this.abandoned(attempt))
				return;
			await Net.joinRoom(code);
			if (this.abandoned(attempt))
				return;
			this.enterDeckSetup();
		} catch (e) {
			if (attempt === this.attempt)
				this.showError(this.joinError, e.message);
		}
	}

	// True if the player navigated away while this create/join/search was
	// pending; leaves any room it ended up in.
	abandoned(attempt) {
		if (attempt === this.attempt)
			return false;
		if (Net.code)
			Net.leave();
		return true;
	}

	// Shows an error in elem, with troubleshooting tips below it if the server was unreachable
	showError(elem, code) {
		elem.textContent = this.errorText(code);
		if (code === "unreachable")
			this.showHelp(elem);
	}

	showHelp(elem) {
		elem.after(this.helpElem);
		this.helpElem.classList.remove("hide");
	}

	errorText(code) {
		switch (code) {
			case "unreachable": return I18N.t("lobby.errUnreachable");
			case "not-found": return I18N.t("lobby.errNotFound");
			case "full": return I18N.t("lobby.errFull");
			default: return I18N.t("lobby.errGeneric", {code});
		}
	}

	copyCode() {
		const code = this.codeElem.textContent;
		if (!Net.code || code !== Net.code)
			return;
		const confirm = () => {
			this.copyHint.textContent = I18N.t("lobby.copied");
			setTimeout(() => this.copyHint.textContent = I18N.t("lobby.clickToCopy"), 1500);
		};
		if (navigator.clipboard) {
			navigator.clipboard.writeText(code).then(confirm).catch(() => this.copyCodeFallback(code, confirm));
		} else {
			this.copyCodeFallback(code, confirm);
		}
	}

	copyCodeFallback(code, confirm) {
		const area = document.createElement("textarea");
		area.value = code;
		document.body.appendChild(area);
		area.select();
		try {
			if (document.execCommand("copy"))
				confirm();
		} finally {
			document.body.removeChild(area);
		}
	}

	// Both players are connected: drop into the deck builder in ready-up mode
	enterDeckSetup() {
		this.stopSearchExtras();
		this.inMultiplayer = true;
		this.localReady = false;
		this.remoteReady = false;
		this.remoteCustomizing = false;
		this.starting = false;
		this.remoteDeckRaw = null;
		this.pendingSeed = null;
		this.leaveAfterNotice = null;
		this.peerChat = false;
		this.peerAfk = false;
		this.peerChatQuick = false;
		this.peerChatText = false;
		this.peerName = "";
		this.peerPic = "";
		this.sentChat = null;
		Net.onMessage = m => this.routeLobby(m);
		this.elem.classList.add("hide");
		ui.toggleSettings.forEach(e => e.classList.remove('lobby-menu'));
		this.statusElem.classList.remove("hide");
		document.getElementById("opponent-preview").classList.add("hide");
		this.startButton.textContent = I18N.t("lobby.ready");
		this.updateStatus();
		AudioManager.playSFX("menu_opening");
	}

	// Called by DeckMaker.startNewGame in multiplayer mode, after the local
	// deck has passed validation
	toggleReady() {
		if (this.starting)
			return;
		if (!this.localReady) {
			this.localReady = true;
			this.sendReady();
			this.startButton.textContent = I18N.t("lobby.cancelReady");
			dm.elem.classList.add("mp-locked");
			this.checkStart();
		} else {
			this.localReady = false;
			Net.send({ t: "lobby-unready" });
			this.startButton.textContent = I18N.t("lobby.ready");
			dm.elem.classList.remove("mp-locked");
		}
		this.updateStatus();
	}

	routeLobby(m) {
		switch (m.t) {
			case "lobby-ready":
				// chat: 1 = their client understands chat messages
				this.peerChat = m.chat === 1;
				this.peerAfk = m.afk === 1;
				this.peerChatQuick = m.chatQuick === true;
				this.peerChatText = m.chatText === true;
				this.peerName = PlayerName.clean(m.name);
				this.peerPic = PlayerPic.clean(m.pic);
				this.syncChatState();
				this.remoteReady = true;
				this.remoteCustomizing = false;
				this.remoteDeckRaw = m.deck;
				this.updateStatus();
				this.checkStart();
				break;
			case "lobby-unready":
				this.remoteReady = false;
				this.remoteCustomizing = false;
				this.remoteDeckRaw = null;
				this.starting = false;
				this.pendingSeed = null;
				this.updateStatus();
				break;
			case "lobby-customizing":
				// Peer left the end screen to edit their deck; still connected
				this.remoteReady = false;
				this.remoteCustomizing = true;
				this.remoteDeckRaw = null;
				this.starting = false;
				this.pendingSeed = null;
				this.updateStatus();
				break;
			case "lobby-start":
				if (Net.role !== "guest")
					break;
				if (!this.localReady) {
					Net.send({ t: "lobby-unready" });
					break;
				}
				Net.send({ t: "lobby-start-ack", seed: m.seed });
				this.beginMatch(m.seed);
				break;
			case "chat-state":
				QuickChat.receiveState(m);
				break;
			case "lobby-start-ack":
				// Start on the seed the guest actually started with: if they
				// re-readied mid-handshake it can be an earlier offer than ours.
				// A guest on an older version acks without a seed: use ours.
				if (m.seed === undefined && this.starting && this.pendingSeed !== null)
					this.beginMatch(this.pendingSeed);
				else if (this.localReady && this.issuedSeeds.has(m.seed))
					this.beginMatch(m.seed); // an invalid deck is refused by mp.startMatch
				break;
		}
	}

	// chat: 1 = we understand chat messages; chatQuick/chatText = our settings;
	// afk: 1 = we answer AFK pass requests; name, pic: ours, left out if we have none
	sendReady() {
		this.sentChat = { quick: Settings.quickChat.isEnabled(), text: Settings.textChat.isEnabled() };
		// Played as sent: another tab can change the deck builder, name or portrait while we wait
		this.sentDeck = JSON.parse(dm.deckToJSON());
		this.sentName = PlayerName.own();
		this.sentPic = PlayerPic.own();
		const m = { t: "lobby-ready", deck: this.sentDeck, chat: 1, afk: 1, chatQuick: this.sentChat.quick, chatText: this.sentChat.text };
		if (this.sentName)
			m.name = this.sentName;
		if (this.sentPic)
			m.pic = this.sentPic;
		Net.send(m);
	}

	// Tells a chat-capable opponent about a toggle since our last lobby-ready
	syncChatState() {
		const quick = Settings.quickChat.isEnabled();
		const text = Settings.textChat.isEnabled();
		const sent = this.sentChat;
		if (!this.inMultiplayer || !Net.code || !this.peerChat || sent === null || (sent.quick === quick && sent.text === text))
			return;
		this.sentChat = { quick, text };
		Net.send({ t: "chat-state", quick, text });
	}

	checkStart() {
		if (this.localReady && this.remoteReady && !this.starting)
			this.initiateStart();
	}

	initiateStart() {
		if (Net.role !== "host")
			return; // the guest waits for the host's lobby-start
		this.starting = true;
		this.pendingSeed = GameRNG.randomSeed();
		this.issuedSeeds.add(this.pendingSeed);
		Net.send({ t: "lobby-start", seed: this.pendingSeed });
		this.updateStatus(I18N.t("lobby.startingGame"));
	}

	beginMatch(seed) {
		const localRaw = this.sentDeck; // the deck the opponent got
		const remoteRaw = this.remoteDeckRaw;
		// A rematch starts straight from the end screen: clear the finished game
		// and hide the scoreboard before the fresh match spins up.
		if (game.state === GameState.END_SCREEN) {
			game.reset();
			game.endScreen.classList.add("hide");
		}
		this.resetReadyState();
		this.issuedSeeds.clear();
		mp.startMatch(seed, localRaw, remoteRaw);
	}

	resetReadyState() {
		this.localReady = false;
		this.remoteReady = false;
		this.remoteCustomizing = false;
		this.starting = false;
		this.remoteDeckRaw = null;
		this.pendingSeed = null;
		this.startButton.textContent = I18N.t("lobby.ready");
		dm.elem.classList.remove("mp-locked");
		this.updateStatus();
	}

	updateStatus(text) {
		if (text === undefined)
			text = this.remoteReady ? I18N.t("lobby.opponentReady")
				: this.localReady ? I18N.t("lobby.waitingReadyUp")
				: I18N.t("lobby.opponentConnected");
		this.statusText.textContent = text;
		// The same ready-up state drives the end-screen "Play Again" button
		if (game.state === GameState.END_SCREEN)
			game.updateRematchButton();
	}

	// End-screen "Play Again": ready up for a rematch with the current decks,
	// reusing the lobby ready/start handshake. When both players have asked, the
	// host drives the restart (lobby-start) exactly as a first match would.
	toggleRematch() {
		if (this.starting)
			return;
		if (!this.localReady) {
			this.localReady = true;
			this.sendReady();
			this.checkStart();
		} else {
			this.localReady = false;
			Net.send({ t: "lobby-unready" });
		}
		game.updateRematchButton();
	}

	// End-screen "Leave": disconnect from the room and return to the main menu.
	leaveFromEndScreen() {
		if (this.leaveAfterNotice) {
			AudioManager.playSFX("menu_opening");
			return this.leaveAfterNotice();
		}
		if (!this.inMultiplayer)
			return;
		AudioManager.playSFX("menu_opening");
		this.inMultiplayer = false;
		mp.deactivate();
		Net.leave();
		if (game.state !== GameState.CUSTOMIZE)
			game.returnToCustomization();
		this.exitMultiplayer();
	}

	// The local player returned to the deck builder while an online match was
	// still live: either the match ended normally (END_SCREEN, stay connected
	// for a rematch) or they quit mid-game (abandon the room)
	onCustomizationOpened() {
		if (!this.inMultiplayer || !mp.active)
			return;
		mp.deactivate();
		Net.onMessage = m => this.routeLobby(m);
		if (game.state === GameState.PLAYING) {
			Net.leave();
			this.exitMultiplayer();
		} else {
			// Left the end screen to edit the deck: stay connected, but let the
			// peer's Play Again status know we're customizing rather than ready
			this.localReady = false;
			Net.send({ t: "lobby-customizing" });
		}
	}

	handlePeerLeft(reason) {
		if (this.inMultiplayer) {
			// Whoever disconnects loses a match in progress: a lost connection
			// on our side is a defeat, the opponent dropping out a walkover
			if (reason === "self")
				this.endMultiplayerGame(I18N.t("lobby.connectionLostTitle"), I18N.t("lobby.connectionLostBody"), "left");
			else
				this.endMultiplayerGame(I18N.t("lobby.oppDisconnectedTitle"), I18N.t("lobby.oppDisconnectedBody"), "walkover");
		} else if (!this.elem.classList.contains("hide")) {
			// connection or room died while waiting in the create or search view
			this.stopSearchExtras();
			for (const status of [this.createStatus, this.searchStatus]) {
				status.textContent = this.errorText("unreachable");
				status.classList.remove("is-waiting");
				if (!status.closest(".lobby-view").classList.contains("hide"))
					this.showHelp(status);
			}
		}
	}

	// Ends an online session from any phase with a notice, then returns to the
	// main menu. Used for disconnects and desyncs.
	// result: how a match still in progress ends up in the match history
	endMultiplayerGame(title, description, result) {
		if (!this.inMultiplayer)
			return;
		if (game.state === GameState.PLAYING && result) {
			MatchHistory.finish(result);
			const note = { left: "lobby.countsAsLoss", walkover: "lobby.countsAsWin", desync: "lobby.notCounted" }[result];
			if (note)
				description += " " + I18N.t(note);
		}
		this.inMultiplayer = false;
		mp.deactivate();
		Net.leave();
		// A notice waiting on the opponent (e.g. "waiting for your opponent to
		// redraw") would never be taken down: the game stops waiting for them
		ui.hideNotification();
		AudioManager.playSFX("warning");
		const toMenu = () => {
			if (game.state !== GameState.CUSTOMIZE)
				game.returnToCustomization();
			this.exitMultiplayer();
		};
		// A finished match can be closed back to: the X keeps the results and
		// the final board up, and leaving them goes to the menu
		const keepResults = game.state !== GameState.END_SCREEN ? null : () => {
			this.leaveAfterNotice = toMenu;
			game.playAgainWrap_elem.classList.add("hide");
			game.customize_elem.classList.add("hide");
			game.leave_elem.classList.remove("hide");
			ui.enablePlayer(true);
		};
		ui.popup(I18N.t("lobby.returnToMenu"), toMenu, null, null, title, description, undefined, keepResults);
	}

	// The match could not start (e.g. the opponent's deck failed validation)
	matchFailed(description) {
		Net.onMessage = m => this.routeLobby(m);
		AudioManager.playSFX("warning");
		ui.popup(I18N.t("lobby.ok"), () => {}, null, null, I18N.t("lobby.couldNotStartTitle"),
			description + I18N.t("lobby.couldNotStartSuffix"));
	}

	// Restores the single-player deck builder UI and shows the main menu
	exitMultiplayer() {
		this.inMultiplayer = false;
		this.leaveAfterNotice = null;
		this.localReady = false;
		this.remoteReady = false;
		this.remoteCustomizing = false;
		this.starting = false;
		this.remoteDeckRaw = null;
		this.pendingSeed = null;
		Net.onMessage = null;
		MatchAlert.stop();
		this.statusElem.classList.add("hide");
		document.getElementById("opponent-preview").classList.remove("hide");
		this.startButton.textContent = I18N.t("lobby.startGame");
		dm.elem.classList.remove("mp-locked");
		this.showMenu();
	}
}

// Optional player names, set on the vs Player screen. Kept in this browser and
// sent to the opponent with lobby-ready; the server only passes them on. No
// name shows as "You" or "Opponent", and the opponent's name (and portrait) can
// be switched off.
var PlayerName = {
	MAX_CHARS: 32,

	init() {
		this.input = document.getElementById("player-name");
		this.input.placeholder = I18N.t("lobby.namePlaceholder");
		this.input.value = Settings.playerName.get();
		this.input.addEventListener("input", () => Settings.playerName.set(this.input.value));
		// Saved as it will be sent: one line, trimmed, cut to length
		this.input.addEventListener("change", () => {
			this.input.value = this.own();
			Settings.playerName.set(this.input.value);
		});
		this.input.addEventListener("keydown", e => {
			if (e.key === "Enter")
				this.input.blur();
		});
		this.showBox = document.getElementById("show-opponent-name");
		this.showBox.checked = Settings.showOpponentName.isEnabled();
		this.showBox.addEventListener("change", () => Settings.showOpponentName.setEnabled(this.showBox.checked));
		// A name cut short on the board shows in full on hover
		for (const box of document.querySelectorAll("#name-me, #name-op"))
			box.addEventListener("mouseenter", () => {
				const text = box.firstElementChild;
				if (text.scrollWidth > text.clientWidth)
					box.setAttribute("data-title", text.textContent);
				else
					box.removeAttribute("data-title");
			});
	},

	// Same rules as chat text: the name comes from the other player
	clean(s) {
		return sanitizeChatText(s, this.MAX_CHARS);
	},

	own() {
		return this.clean(Settings.playerName.get());
	},

	// What we are called on the board, in the chat, history and replays
	mine(name = this.own()) {
		return name || I18N.t("game.you");
	},

	// What the opponent is called there
	label(name) {
		return name && Settings.showOpponentName.isEnabled() ? name : I18N.t("game.opponent");
	},
};
PlayerName.init();

// Optional portraits cut from card art, picked on the vs Player screen. Only
// the id goes to the opponent (lobby-ready), and an id not in the list is no
// portrait, so no file path is ever built from what they sent. Hidden along
// with their name, so a portrait can't give away who they are either.
var PlayerPic = {
	// id: the card the portrait is cut from, which also names it
	LIST: {
		geralt: "neutral_geralt", ciri: "neutral_ciri", yennefer: "neutral_yennefer", triss: "neutral_triss",
		vesemir: "neutral_vesemir", dandelion: "neutral_dandelion", zoltan: "neutral_zoltan", regis: "neutral_emiel",
		foltest: "realms_foltest_silver", roche: "realms_vernon", dijkstra: "realms_dijkstra", philippa: "realms_philippa",
		emhyr: "nilfgaard_emhyr_gold", letho: "nilfgaard_letho", cahir: "nilfgaard_cahir",
		francesca: "scoiatael_francesca_gold", iorveth: "scoiatael_iorveth", saskia: "scoiatael_saskia",
		eredin: "monsters_eredin_copper", imlerith: "monsters_imlerith",
		crach: "skellige_crach_an_craite", cerys: "skellige_cerys", ermion: "skellige_ermion",
		roach: "neutral_roach",
	},

	init() {
		this.button = document.getElementById("player-pic");
		this.modal = document.getElementById("pic-modal");
		this.grid = this.modal.querySelector(".pic-grid");
		for (const id of ["", ...Object.keys(this.LIST)]) {
			const cell = document.createElement("button");
			cell.type = "button";
			cell.className = "pic-cell";
			cell.dataset.pic = id;
			cell.style.backgroundImage = id ? this.url(id) : "url('img/icons/profile.png')";
			cell.setAttribute("data-title", this.title(id));
			cell.setAttribute("aria-label", this.title(id));
			cell.addEventListener("click", () => this.pick(id));
			this.grid.append(cell);
		}
		this.button.addEventListener("click", () => this.open());
		this.modal.querySelector(".fb-close").addEventListener("click", () => this.close());
		this.modal.addEventListener("click", e => { if (e.target === this.modal) this.close(); });
		document.addEventListener("keydown", e => { if (e.key === "Escape" && !this.modal.classList.contains("hide")) this.close(); });
		this.sync();
	},

	clean(id) {
		return typeof id === "string" && Object.hasOwn(this.LIST, id) ? id : "";
	},

	own() {
		return this.clean(Settings.playerPic.get());
	},

	// Only for ids that passed clean()
	url(id) {
		return "url('img/portraits/" + id + ".jpg')";
	},

	// The opponent's portrait, if names are shown
	shown(id) {
		return Settings.showOpponentName.isEnabled() ? this.clean(id) : "";
	},

	title(id) {
		if (!id)
			return I18N.t("lobby.picNone");
		const key = "lobby.picNames." + id;
		if (I18N.t(key) !== key)
			return I18N.t(key);
		const card = card_dict.find(c => c.deck + "_" + c.filename === this.LIST[id]);
		return card ? I18N.card(card.name) : id;
	},

	open() {
		this.sync();
		this.modal.classList.remove("hide");
		(this.grid.querySelector(".pic-cell.on") || this.grid.firstElementChild).focus();
	},

	close() {
		this.modal.classList.add("hide");
		this.button.focus();
	},

	pick(id) {
		Settings.playerPic.set(id);
		this.sync();
		this.close();
	},

	// The button and the grid show what's saved: another tab may have changed it
	sync() {
		const own = this.own();
		this.button.style.backgroundImage = own ? this.url(own) : "";
		this.button.classList.toggle("has-pic", !!own);
		this.button.setAttribute("aria-label", I18N.t("lobby.picChoose") + ": " + this.title(own));
		for (const cell of this.grid.children)
			cell.classList.toggle("on", cell.dataset.pic === own);
	},
};
PlayerPic.init();

// Match found: sound, desktop notification and, while the player is away, a
// flashing tab.
var MatchAlert = {
	FLASH_MS: 1000,
	timer: null,
	title: null,
	notif: null,
	hint: null, // i18n key shown under the notification checkbox

	init() {
		// Own copy, so its volume doesn't affect the in-game horn
		this.sound = getAudio("horn");
		this.soundBoxes = [...document.getElementsByClassName("lobby-alert-box")];
		this.soundBoxes.forEach(b => b.addEventListener("change", () => {
			Settings.matchAlert.setEnabled(b.checked);
			this.syncSound();
		}));
		this.volumeRows = [...document.getElementsByClassName("lobby-alert-volume-row")];
		this.volumeRows.forEach(row => {
			const slider = row.querySelector(".lobby-alert-volume");
			slider.setAttribute("aria-label", I18N.t("music.volume"));
			slider.addEventListener("input", () => {
				Settings.matchAlertVolume.set(slider.value);
				this.syncSound();
			});
			row.querySelector(".lobby-alert-test").addEventListener("click", () => this.playSound());
		});
		this.syncSound();

		// Android needs a service worker, iOS a home-screen install
		this.canNotify = typeof Notification !== "undefined" && window.isSecureContext && !/Android/i.test(navigator.userAgent);
		this.notifyBoxes = [...document.getElementsByClassName("lobby-notify-box")];
		this.notifyHints = [...document.getElementsByClassName("lobby-notify-hint")];
		if (this.canNotify) {
			this.notifyBoxes.forEach(b => b.addEventListener("change", () => this.toggleNotify(b.checked)));
			if (navigator.permissions)
				navigator.permissions.query({ name: "notifications" }).then(st => st.onchange = () => this.syncNotify()).catch(() => {});
			this.syncNotify();
		} else
			document.querySelectorAll(".lobby-notify").forEach(e => e.classList.add("hide"));

		const back = () => {
			if (this.looking())
				this.stop();
			if (this.canNotify)
				this.syncNotify();
		};
		document.addEventListener("visibilitychange", back);
		window.addEventListener("focus", back);
	},

	getVolume() {
		const v = parseInt(Settings.matchAlertVolume.get(), 10);
		return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 80;
	},

	soundOn() {
		return Settings.matchAlert.isEnabled() && this.getVolume() > 0;
	},

	syncSound() {
		const on = Settings.matchAlert.isEnabled();
		const v = this.getVolume();
		this.soundBoxes.forEach(b => b.checked = on);
		this.volumeRows.forEach(row => {
			const slider = row.querySelector(".lobby-alert-volume");
			slider.value = v;
			slider.disabled = !on;
			slider.style.setProperty("--vol", v + "%");
			row.querySelector(".lobby-alert-volume-value").textContent = v + "%";
			row.querySelector(".lobby-alert-test").disabled = !on;
			row.classList.toggle("off", !on);
		});
	},

	playSound() {
		this.sound.volume = this.getVolume() / 100;
		this.sound.currentTime = 0;
		const p = this.sound.play();
		if (p)
			p.catch(() => {}); // autoplay blocked
	},

	looking() {
		return !document.hidden && document.hasFocus();
	},

	notifyOn() {
		return this.canNotify && Settings.matchNotify.isEnabled() && Notification.permission === "granted";
	},

	// Kept on while blocked, so unblocking re-ticks the box
	syncNotify() {
		const perm = Notification.permission;
		if (perm === "granted")
			this.hint = null;
		else if (perm === "denied" && Settings.matchNotify.isEnabled())
			this.hint = "lobby.notifyBlocked";
		this.notifyBoxes.forEach(b => b.checked = this.notifyOn());
		this.showHint(this.hint);
	},

	showHint(key) {
		this.notifyHints.forEach(h => {
			h.classList.toggle("hide", !key);
			if (key) {
				h.setAttribute("data-i18n", key);
				h.textContent = I18N.t(key);
			}
		});
	},

	async toggleNotify(on) {
		this.hint = null;
		Settings.matchNotify.setEnabled(on);
		if (on && Notification.permission === "default") {
			this.notifyBoxes.forEach(b => b.checked = true);
			this.showHint("lobby.notifyAsk");
			let perm;
			try {
				perm = await Notification.requestPermission();
			} catch (e) {}
			perm = perm || Notification.permission;
			if (perm === "default") {
				// Dismissed: the browser can ask again
				Settings.matchNotify.disable();
				this.hint = "lobby.notifyDismissed";
			}
		}
		this.syncNotify();
	},

	fire() {
		if (this.soundOn())
			this.playSound();
		if (this.looking())
			return;
		this.flash();
		if (this.notifyOn())
			this.notify();
	},

	notify() {
		try {
			const n = new Notification(I18N.t("lobby.matchFoundTitle"), {
				body: I18N.t("lobby.matchFoundBody", { ready: I18N.t("lobby.ready") }),
				icon: "favicon.ico",
				tag: "gwent-match",
				requireInteraction: true,
				silent: this.soundOn(), // our sound already plays
			});
			n.onclick = () => {
				window.focus();
				this.stop();
			};
			this.notif = n;
		} catch (e) {
			this.notif = null;
		}
	},

	warningIcon() {
		if (this.warnIcon === undefined) {
			const c = document.createElement("canvas");
			c.width = c.height = 32;
			const g = c.getContext("2d");
			g.fillStyle = "#d4553f";
			g.beginPath();
			g.roundRect ? g.roundRect(0, 0, 32, 32, 6) : g.rect(0, 0, 32, 32);
			g.fill();
			g.fillStyle = "#fff";
			g.font = "bold 28px sans-serif";
			g.textAlign = "center";
			g.textBaseline = "middle";
			g.fillText("!", 16, 18);
			try {
				this.warnIcon = c.toDataURL("image/png");
			} catch (e) {
				this.warnIcon = null;
			}
		}
		return this.warnIcon;
	},

	// Icon (and theme colour) flips every tick, title every second tick
	flash() {
		if (this.timer)
			return;
		this.title = document.title;
		this.icon = document.querySelector("link[rel~='icon']");
		this.iconHref = this.icon && this.icon.getAttribute("href");
		this.theme = document.querySelector("meta[name='theme-color']");
		this.themeColor = this.theme && this.theme.getAttribute("content");
		const warn = this.warningIcon();
		const msg = I18N.t("lobby.matchFoundTitle");
		let n = 0;
		const tick = () => {
			const red = n % 2 === 0;
			if (n % 4 === 0 || n % 4 === 2)
				document.title = n % 4 === 0 ? msg : this.title;
			if (this.icon && warn)
				this.icon.setAttribute("href", red ? warn : this.iconHref);
			if (this.theme)
				this.theme.setAttribute("content", red ? "#d4553f" : this.themeColor);
			n++;
		};
		tick();
		this.timer = setInterval(tick, this.FLASH_MS);
	},

	stop() {
		if (this.notif) {
			this.notif.close();
			this.notif = null;
		}
		if (!this.timer)
			return;
		clearInterval(this.timer);
		this.timer = null;
		document.title = this.title;
		if (this.icon)
			this.icon.setAttribute("href", this.iconHref);
		if (this.theme)
			this.theme.setAttribute("content", this.themeColor);
	},
};
MatchAlert.init();

var lobby = new Lobby();
ui.toggleSettings.forEach(e => e.classList.add('lobby-menu'));
