"use strict"

class Enum {constructor(val){this.val = val;} toString(){return this.val;}};

// Scales every game delay (sleep, fades, polls): a fast replay runs the same
// game code with shorter waits
const GameSpeed = { factor: 1 };

// A wait of no time at all. setTimeout(0) is held back to 4ms once nested and
// a move makes dozens of waits, so a replay skipping ahead used this instead.
const zeroDelay = (() => {
	const channel = new MessageChannel();
	const waiting = [];
	channel.port1.onmessage = () => waiting.shift()();
	return () => new Promise(resolve => {
		waiting.push(resolve);
		channel.port2.postMessage(0);
	});
})();

const DURATION_CARD_PLACEMENT = 1000;
// How long mustered cards are highlighted before the first one flies to the board
const DURATION_MUSTER_TELEGRAPH = 600;

const DUR_FADE_STEP = 10;

const CLICK_EVENT_SFX = () => AudioManager.playSFX('ui_card');

const addMouseEnterSFXBySelector = selector => {
	[...document.querySelectorAll(selector)].forEach(e =>
	e.addEventListener('mouseenter', CLICK_EVENT_SFX));
};

class Controller {}

// Makes decisions for the AI opponent player
class ControllerAI {
	constructor(player) {
		this.player = player;
	}
	
	// Collects data and weighs options before taking a weighted random action
	async startTurn(player){
		// Nilfgaard wins ties, except against another Nilfgaard deck (a draw)
		if (player.opponent().passed && (player.winning || 
				player.deck.faction === "nilfgaard" && player.opponent().deck.faction !== "nilfgaard" && player.total === player.opponent().total) ){
			await player.passRound();
			return;
		}
		let data_max = this.getMaximums();
		let data_board = this.getBoardData();
		let weights = player.hand.cards.map(c => 
			({weight: this.weightCard(c, data_max, data_board), action: async () => await this.playCard(c, data_max, data_board)}) );
		if (player.canUseLeader())
			weights.push( {weight: this.weightLeader(player.leader, data_max, data_board), action: async () => await player.activateLeader()} );
		weights.push( {weight: this.weightPass(), action: async () => await player.passRound()} );
		// Some leaders weigh -1 when useless; a negative total would make the
		// pick below run past the end of the list or land on a 0-weight card.
		weights.forEach(w => w.weight = Math.max(0, w.weight));
		let weightTotal = weights.reduce( (a,c) => a + c.weight, 0);
		if (weightTotal === 0){
			for (let i=0; i<player.hand.cards.length; ++i) {
				let card = player.hand.cards[i];
				if (card.row === "weather" && this.weightWeather(card) > -1 || card.abilities.includes("avenger")) {
					await weights[i].action();
					return;
				}
			}
			await player.passRound();
		} else {
			let rand = GameRNG.ai.int(weightTotal);
			for (var i=0; i < weights.length; ++i) {
				rand -= weights[i].weight;
				if (rand < 0)
					break;
			}
			await weights[i].action();
		}
	}
	
	// Collects data about card with the hightest power on the board
	getMaximums(){
		let rmax = board.row.map(r =>  ({row: r, cards: r.cards.filter(c => c.isUnit()).reduce( (a,c) => 
			(!a.length|| a[0].power < c.power) ? [c] : a[0].power === c.power ? a.concat([c]) : a
		, []) }) );
		
		let max = rmax.filter((r,i) => r.cards.length && i < 3).reduce((a,r) => Math.max(a, r.cards[0].power), 0);
		let max_me = rmax.filter((r,i) => i < 3 && r.cards.length && r.cards[0].power === max).reduce((a,r) => 
			a.concat(r.cards.map(c => ({row:r, card:c})))
		, []);
		
		max = rmax.filter((r,i) => r.cards.length && i > 2).reduce((a,r) => Math.max(a, r.cards[0].power), 0);
		let max_op = rmax.filter((r,i) => i > 2 && r.cards.length && r.cards[0].power === max).reduce((a,r) => 
			a.concat(r.cards.map(c => ({row:r, card:c})))
		, []);
		
		return {rmax: rmax, me: max_me, op: max_op};
	}
	
	// Collects data about the types of cards on the board and in each player's graves
	getBoardData(){
		let data = this.countCards(new CardContainer());
		Object.keys([0,1,2]).map(i => board.row[i]).forEach(r => this.countCards(r, data));
		data.grave_me = this.countCards(this.player.grave);
		data.grave_op = this.countCards(this.player.opponent().grave);
		return data;
	}
	
	// Catalogs the kinds of cards in a given CardContainer
	countCards(container, data){
		data = data ? data : {spy: [], medic: [], bond: {}, scorch: []};
		container.cards.filter(c => c.isUnit()).forEach(c => {
			for (let x of c.abilities) {
				switch (x) {
					case "spy":
					case "medic":
						data[x].push(c);
						break;
					case "scorch_r": case "scorch_c": case "scorch_s":
						data["scorch"].push(c);
						break;
					case "bond":
						if (!data.bond[c.name])
							data.bond[c.name] = 0;
						data.bond[c.name]++;
				}
			}
		});
		return data;
	}
	
	// Swaps a card from the hand with the deck if beneficial
	redraw() {
		const card = this.discardOrder({holder:this.player})[0];
		if (card && card.power < 15) {
			this.player.deck.swap(this.player.hand, card);
		}
	}
	
	// Orders discardable cards from most to least discardable
	discardOrder(card) {
		let cards = [];
		let groups = {};
		let musters = card.holder.hand.cards.filter(c => c.abilities.includes("muster"));
		while (musters.length > 0) {
			let curr = musters.pop();
			let i = curr.name.indexOf('-');
			let name = i === -1 ? curr.name : curr.name.substring(0, i).trim();
			if (!groups[name])
				groups[name] = [];
			let group = groups[name];
			group.push(curr);
			for (let j=musters.length-1; j>=0; j--)
				if (musters[j].name.startsWith(name))
					group.push( musters.splice(j,1)[0] );
		}
		
		for (let group of Object.values(groups)) {
			group.sort(Card.compare);
			group.pop();
			cards.push(...group);
		}
		
		let weathers = card.holder.hand.cards.filter(c => c.row === "weather");
		if (weathers.length > 1){
			weathers.splice(GameRNG.ai.int(weathers.length), 1);
			cards.push(...weathers);
		}
		
		let normal = card.holder.hand.cards.filter(c => c.abilities.length === 0);
		normal.sort(Card.compare);
		cards.push(...normal);
		return cards;
	}
	
	// Tells the Player that this object controls to play a card
	async playCard(c, max, data){
		if (c.name === "Commander's Horn")
			await this.horn(c);
		else if (c.name === "Mardroeme")
			await this.mardroeme(c);
		else if (c.name === "Decoy")
			await this.decoy(c, max, data);
		else if (c.name === "Scorch")
			await this.scorch(c, max, data);
		else
			await this.player.playCard(c);
	}
	
	// Plays a Commander's Horn to the most beneficial row. Assumes at least one viable row.
	async horn(card){
		let rows = [0,1,2].map(i => board.row[i]).filter(r => r.special === null);
		let max_row;
		let max = 0;
		for (let i=0; i<rows.length; ++i) {
			let r = rows[i];
			let dif = [0, 0];
			this.calcRowPower(r, dif, true);
			r.effects.horn++;
			this.calcRowPower(r, dif, false);
			r.effects.horn--;
			let score = dif[1] - dif[0];
			if (max < score){
				max = score;
				max_row = r;
			}
		}
		await this.player.playCardToRow(card, max_row);
	}
	
	// Plays a Mardroeme to the most beneficial row. Assumes at least one viable row.
	async mardroeme(card){ // TODO skellige
		let row, max = 0;
		for (let i=1; i<3; i++){
			let curr = this.weightMardroemeRow(card, board.row[i]);
			if (curr > max){
				max = curr;
				row = board.row[i];
			}
		}
		await this.player.playCardToRow(card, row);
	}
	
	// Selects a card to remove from a Grave. Assumes at least one valid card.
	medic(card, grave){
		let data = this.countCards(grave);
		let targ;
		if (data.spy.length){
			let min = data.spy.reduce( (a,c) => Math.min(a, c.power), Number.MAX_VALUE);
			targ = data.spy.filter(c => c.power === min)[0];
		} else if (data.medic.length) {
			let max = data.medic.reduce( (a,c) => Math.max(a, c.power), -Infinity);
			targ = data.medic.filter(c => c.power === max)[0];
		} else if (data.scorch.length) {
			targ = data.scorch[GameRNG.ai.int(data.scorch.length)];
		} else {
			let units = grave.findCards(c => c.isUnit());
			targ = units.reduce( (a,c) => a.power < c.power ? c : a, units[0] );
		}
		return targ;
	}
	
	// Selects a card to return to the Hand and replaces it with a Decoy. Assumes at least one valid card.
	async decoy(card, max, data) {
		let targ, row;
		if (data.spy.length){
			let min = data.spy.reduce( (a,c) => Math.min(a, c.power), Number.MAX_VALUE);
			targ = data.spy.filter(c => c.power === min)[0];
		} else if (data.medic.length) {
			targ = data.medic[GameRNG.ai.int(data.medic.length)];
		} else if (data.scorch.length) {
			targ = data.scorch[GameRNG.ai.int(data.scorch.length)];
		} else {
			let pairs = max.rmax.filter((r,i) => i<3 && r.cards.length).reduce((a,r) => 
				r.cards.map(c => ({r:r.row, c:c})).concat(a)
			, []);
			let pair = pairs[GameRNG.ai.int(pairs.length)];
			targ = pair.c;
			row = pair.r;
		}
		
		for (let i = 0; !row ; ++i){
			if (board.row[i].cards.indexOf(targ) !== -1){
				row = board.row[i];
				break;
			}
		}
		
		// sleep, not setTimeout: a fast replay scales it like the rest of the game
		sleep(1000).then(() => board.toHand(targ, row));
		await this.player.playCardToRow(card, row);
	}
	
	// Tells the controlled Player to play the Scorch card
	async scorch(card, max, data){
		await this.player.playScorch(card);
	}

	// Gets the row that would be best for the passed agile card
	determineAgileRow(card)
	{
		const close = board.getRow(card, "close", card.holder);
		const ranged = board.getRow(card, "ranged", card.holder);
		const vClose = close.getVirtualCopy();
		const vRanged = ranged.getVirtualCopy();
		vClose.cards.push(card);
		vClose.updateState(card, true);
		vRanged.cards.push(card);
		vRanged.updateState(card, true);
		const dif = (vClose.calcScore() - close.calcScore()) - (vRanged.calcScore() - ranged.calcScore());
		return dif > 0 ? close : dif < 0 ? ranged : GameRNG.ai.coin() ? close : ranged; 
	}

	// Assigns a weight for how likely the conroller is to Pass the round
	weightPass(){
		if (this.player.health === 1)
			return 0;
		let dif = this.player.opponent().total - this.player.total;
		if (dif > 30)
			return 100;
		if (dif < -30 && this.player.opponent().hand.cards.length - this.player.hand.cards.length > 2)
			return 100;
		return Math.floor(Math.abs(dif));
	}
	
	// Assigns a weight for how likely the controller is to activate its leader ability
	weightLeader(card, max, data) {
		let w = ability_dict[card.abilities[0]].weight;
		if (ability_dict[card.abilities[0]].weight) {
			let score = w(card, this, max, data);
			return score;
		}
		return 10 + (game.roundCount-1) * 15;
	}
	
	// Assigns a weight for how likely the controller will use a scorch-row card
	weightScorchRow(card, max, row_name) {
		let index = 3 + (row_name==="close" ? 0 : row_name==="ranged" ? 1 : 2);
		if (board.row[index].total < 10)
			return 0;
		let score = max.rmax[index].cards.reduce((a,c) => a + c.power, 0);
		return score;
	}
	
	// Calculates a weight for how likely the conroller will use horn on this row
	weightHornRow(card, row){
		return row.special !== null ? 0 : this.weightRowChange(card, row);
	}
	
	// Calculates weight for playing a card on a given row, min 0
	weightRowChange(card, row){
		return Math.max(0, this.weightRowChangeTrue(card, row));
	}
	
	// Calculates weight for playing a card on the given row
	weightRowChangeTrue(card, row) {
		let dif = [0,0];
		this.calcRowPower(row, dif, true);
		row.updateState(card, true);
		this.calcRowPower(row, dif, false);
		if (!card.isSpecial())
			dif[0] -= row.calcCardScore(card);
		row.updateState(card, false);
		return dif[1] - dif[0];
	}
	
	// Calculates the weight for playing a weather card
	weightWeather(card) {
		let rows;
		if (card.name === "Clear Weather")
			rows = Object.values(weather.types).filter(t => t.count > 0).flatMap(t => t.rows);
		else
			rows = Object.values(weather.types).filter(t => t.count === 0 && t.name === card.abilities[0]).flatMap(t => t.rows);
		if (!rows.length)
			return 1;
		let dif = [0,0];
		rows.forEach( r => {
			let state = r.effects.weather;
			this.calcRowPower(r, dif, true);
			r.effects.weather = !state;
			this.calcRowPower(r, dif, false);
			r.effects.weather = state;
		});
		return dif[1] - dif[0];
	}
	
	// Calculates the weight for playing a mardroeme card
	weightMardroemeRow(card, row){
		if (card.name === "Mardroeme" && row.special !== null)
			return 0;
		let ermion = card.holder.hand.cards.filter(c => c.name === "Ermion").length > 0;
		if (ermion && card.name !== "Ermion" && row === board.row[1])
			return 0;
		let name = row === board.row[1] ? "Young Berserker" : "Berserker";
		let n = row.cards.filter(c => c.name === name).length;
		let weight = row === board.row[2] ? 10*n : 8*n*n - 2*n
		return Math.max(1, weight);
	}
	
	// Calculates the weight for cards with the medic ability
	weightMedic(data, score, owner){
		let units = owner.grave.findCards(c => c.isUnit());
		let grave = data["grave_" + owner.opponent().tag];
		return !units.length ? Math.min(1,score) : score + (grave.spy.length ? 50 : grave.medic.length ? 15 : grave.scorch.length  ? 10 : this.player.health === 1 ? 1 : 0);
	}
	
	// Calculates the weight for cards with the berserker ability
	weightBerserker(card, row, score){
		if (card.holder.hand.cards.filter(c => c.abilities.includes("mardroeme")).length < 1 && !row.effects.mardroeme > 0)
			return score;
		score -= card.basePower;
		if (card.row === "close")
			score += 14;
		else {
			let n = 0;
			if (!row.effects.mardroeme)
				n = row.cards.filter(c => c.name === "Young Berserker").length;
			else
				n = row.cards.filter(c => c.name === "Transformed Young Vildkaarl").length;
			score = 8*((n+1)*(n+1) - n*n) + n*score;
		}
		return Math.max(1, score);
	}
	
	// Calculates the weight for a weather card if played from the deck
	weightWeatherFromDeck(card, weather_id) {
		if (card.holder.deck.findCard(c => c.abilities.includes(weather_id)) === undefined)
			return 0;
		return this.weightCard({abilities:[weather_id], row:"weather"});
	}
	
	// Assigns a weights for how likely the controller with play a card from its hand
	weightCard(card, max, data){
		if (card.name === "Decoy")
			return data.spy.length ? 50 : data.medic.length ? 15 : data.scorch.length  ? 10 : max.me.length ? 1 : 0;
		if (card.name === "Commander's Horn") {
			let rows = [0,1,2].map(i => board.row[i]).filter(r => r.special === null);
			if (!rows.length)
				return 0;
			rows = rows.map(r => this.weightHornRow(card, r) );
			return Math.max(...rows)/2;
		}
		
		if (card.abilities) {
			if (card.abilities.includes("scorch")) {
				let power_op = max.op.length ? max.op[0].card.power : 0;
				let power_me = max.me.length ? max.me[0].card.power : 0;
				let total_op = power_op * max.op.length;
				let total_me = power_me * max.me.length;
				return power_me > power_op ? 0 : power_me < power_op ? total_op : Math.max(0, total_op - total_me);
			}
			if (card.abilities.includes("decoy")) {
				return data.spy.length ? 50 : data.medic.length ? 15 : data.scorch.length  ? 10 : max.me.length ? 1 : 0;
			}
			if (card.abilities.includes("mardroeme")) {
				let rows = [1,2].map(i => board.row[i]);
				return Math.max(...rows.map(r => this.weightMardroemeRow(card, r)) );
			}
		}
		
		if (card.row === "weather") {
			return Math.max(0, this.weightWeather(card));
		}
		
		let row;
		if (card.row === 'agile')
			row = this.determineAgileRow(card);
		else
			row = board.getRow(card, card.row === "agile" ? "close" : card.row, this.player);
		let score = row.calcCardScore(card);
		switch(card.abilities[card.abilities.length -1])
		{
			case "bond": 
			case "morale":
			case "horn":
				score = this.weightRowChange(card, row); break;
			case "medic": 
				score = this.weightMedic(data, score, card.holder);	break;
			case "spy": score = 15 + score; break;
			case "muster": score *= 3; break;
			case "scorch_c":
				score = Math.max(1, this.weightScorchRow(card, max, "close")); break;
			case "scorch_r": 
				score = Math.max(1, this.weightScorchRow(card, max, "ranged")); break;
			case "scorch_s":
				score = Math.max(1, this.weightScorchRow(card, max, "siege")); break;
			case "berserker":
				score = this.weightBerserker(card, row, score); break;
			case "avenger": case "avenger_kambi":
				return score + ability_dict[card.abilities[card.abilities.length -1]].weight();
		}
		
		return score;
	}
	
	// Calculates the current power of a row associated with each Player
	calcRowPower(r, dif, add){
		r.findCards(c => c.isUnit()).forEach(c => {
			let p = r.calcCardScore(c); 
			c.holder === this.player ? (dif[0]+= add ? p : -p) : (dif[1]+= add ? p : -p);
		});
	}
}

// Can make actions during turns like playing cards that it owns
class Player {
	constructor(id, name, deck, remote = false) {
		this.id = id;
		this.tag = (id === 0) ? "me" : "op";
		this.controller = (id === 0) ? new Controller() : remote ? new ControllerRemote(this) : new ControllerAI(this);

		this.hand = (id === 0) ? new Hand(document.getElementById("hand-row")) : remote ? new HandRemote() : new HandAI();
		this.grave =  new Grave( document.getElementById("grave-" + this.tag));
		this.deck = new Deck(deck.faction, document.getElementById("deck-" + this.tag));
		this.deck.rngRole = mp.roleOfId(id);
		this.deck_data = deck;
		
		this.leader = new Card(deck.leader, this);
		this.elem_leader = document.getElementById("leader-" + this.tag);
		this.elem_leader.children[0].replaceChildren( this.leader.elem );

		this.reset();
		
		this.name = name;
		document.querySelector("#name-" + this.tag + " > span").textContent = name; // can be the opponent's own name

		document.getElementById("deck-name-" +this.tag).innerHTML = I18N.faction(deck.faction, "name", factions[deck.faction].name);
		let x = document.querySelector("#stats-" +this.tag+ " .profile-img > div > div");
		x.style.backgroundImage = iconURL("deck_shield_" + deck.faction);
		this.setPic(""); // the slot is shared by every match: online ones set theirs after
	}

	// A portrait (a PlayerPic id) in place of the silhouette, or "" for none
	setPic(pic) {
		this.pic = pic;
		const elem = document.querySelector("#stats-" + this.tag + " .profile-img");
		elem.classList.toggle("has-pic", !!pic);
		elem.style.setProperty("--pic", pic ? PlayerPic.url(pic) : "none");
	}
	
	// Sets default values
	reset(){
		this.grave.reset();
		this.hand.reset();
		this.deck.reset();
		this.deck.initializeFromID(this.deck_data.cards, this);
		
		this.health = 2;
		this.total = 0;
		this.awaitingAction = false;
	
		this.enableLeader();
		this.setPassed(false);
		this.setWinning(false);
		document.getElementById("gem1-" +this.tag).classList.add("gem-on");
		document.getElementById("gem2-" +this.tag).classList.add("gem-on");
	}
	
	// Returns the opponent Player
	opponent(){
		return board.opponent(this);
	}
	
	// Updates the player's total score and notifies the gamee
	updateTotal(n){
		this.total += n;
		document.getElementById("score-total-" + this.tag).children[0].innerHTML = this.total;
		board.updateLeader();
	}
	
	// Puts the player in the winning state
	setWinning(isWinning) {
		document.getElementById("score-total-" + this.tag).classList.toggle("score-leader", isWinning);
		this.winning = isWinning;
	}
	
	// Puts the player in the passed state
	setPassed(hasPassed) {
		document.getElementById("passed-" + this.tag).classList.toggle("passed", hasPassed);
		this.passed = hasPassed;
	}
	
	// Sets up board for turn
	async startTurn(){
		this.turnSession = game.session;
		document.getElementById("stats-" + this.tag).classList.add("current-turn");
		AfkClock.start(this);
		if (this.canUseLeader())
			this.elem_leader.children[1].classList.remove("hide");
		
		// A replayed local player acts from the recording, not from clicks
		if (this === player_me && !mp.isRemote(this)) {
			this.awaitingAction = true;
			document.getElementById("pass-button").classList.remove("noclick");
		}
		
		if (typeof this.controller.startTurn === "function") {
			await this.controller.startTurn(this);
		}
	}
	
	// Claims the local player's single action for this turn. Fails if it is not
	// their turn or they already acted: input can slip through while a play is
	// still resolving (e.g. after picking a row for an agile medic revival), and
	// acting again would end the opponent's turn instead.
	takeAction(){
		if (game.currPlayer !== this || !this.awaitingAction)
			return false;
		this.awaitingAction = false;
		AfkClock.stop();
		return true;
	}
	
	// Passes the round and ends the turn
	passRound(){
		this.setPassed(true);
		EventManager.roundPassed.dispatch(this, game.roundCount);
		this.endTurn();
	}
	
	// Plays a scorch card
	async playScorch(card){
		await this.playCardAction(card, async () => await ability_dict["scorch"].activated(card));
	}
	
	// Plays a card to a specific row
	async playCardToRow(card, row){
		await this.playCardAction(card, async () => await board.moveTo(card, row, this.hand));
	}
	
	// Plays a card to the board
	async playCard(card){
		await this.playCardAction(card, async () => await card.autoplay(this.hand));
	}
	
	// Shows a preview of the card being played, plays it to the board and ends the turn
	async playCardAction(card, action){
		const session = game.session;
		ui.showPreviewVisuals(card);
		await sleep(1000);
		if (session !== game.session)
			return abandon();
		ui.hidePreview(card);
		await action();
		this.endTurn();
	}
	
	// Handles end of turn visuals and behavior the notifies the game
	endTurn(){
		// An action from a game that has since been left must not end a turn
		// in the next one
		if (this.turnSession !== game.session)
			return;
		AfkClock.stop();
		if (!this.passed && !this.canPlay())
			this.setPassed(true);
		if (this === player_me){
			document.getElementById("pass-button").classList.add("noclick");
		}
		document.getElementById("stats-" + this.tag).classList.remove("current-turn");
		this.elem_leader.children[1].classList.add("hide");
		game.endTurn()
	}
	
	// Tells the the Player if it won the round. May damage health.
	endRound(win){
		if (!win) {
			if (this.health < 1)
				return;
			document.getElementById("gem" + this.health + "-" +this.tag).classList.remove("gem-on");
			this.health--;
		}
		this.setPassed(false);
		this.setWinning(false);
	}
	
	// Returns true if the Player can make any action other than passing
	canPlay() {
		return this.hand.cards.length > 0 || this.canUseLeader();
	}
	
	// Returns true if the leader is unused and its ability can be activated now
	canUseLeader() {
		return this.leaderAvailable && this.leader.abilities.every(x => ability_dict[x].usable?.(this.leader) ?? true);
	}
	
	// Use a leader's Activate ability, then disable the leader
	async activateLeader() {
		const session = game.session;
		ui.showPreviewVisuals(this.leader);
		await sleep(1500);
		if (session !== game.session)
			return abandon();
		ui.hidePreview(this.leader);
		await this.leader.activated[0](this.leader, this);
		this.disableLeader();
		this.endTurn();
	}
	
	// Disable access to leader ability and toggles leader visuals to off state
	disableLeader(){
		this.leaderAvailable = false;
		let elem = this.elem_leader.cloneNode(true);
		this.elem_leader.parentNode.replaceChild(elem, this.elem_leader);
		this.elem_leader = elem;
		this.elem_leader.children[0].classList.add("fade");
		this.elem_leader.children[1].classList.add("hide");
		this.elem_leader.addEventListener("click", async () => await ui.viewCard(this.leader), false);
		this.elem_leader.addEventListener('mouseenter', CLICK_EVENT_SFX);
		this.elem_leader.children[0].setAttribute('data-title', I18N.t("game.viewLeader"));
	}

	// Enable access to leader ability and toggles leader visuals to on state
	enableLeader() {
		this.leaderAvailable = this.leader.activated.length > 0;
		let elem = this.elem_leader.cloneNode(true);
		this.elem_leader.parentNode.replaceChild(elem, this.elem_leader);
		this.elem_leader = elem;
		this.elem_leader.children[0].classList.remove("fade");
		this.elem_leader.children[1].classList.remove("hide");
		
		if (this.id === 0 && this.leader.activated.length > 0){
			this.elem_leader.addEventListener("click",
				async () => await ui.viewCard(this.leader, ui.isLocked() || game.state === GameState.END_SCREEN || !this.canUseLeader() ? undefined : async () => {
					if (!this.canUseLeader() || !this.takeAction())
						return;
					AudioManager.playSFX('open');
					mp.send({t: "leader"});
					await this.activateLeader();
		}	), false);
			this.elem_leader.children[0].setAttribute('data-title', I18N.t("game.playLeader"));
		} else {
			this.elem_leader.addEventListener("click", async () => await ui.viewCard(this.leader), false);
		}
		this.elem_leader.addEventListener('mouseenter', CLICK_EVENT_SFX);
		
		// TODO set crown color
	}
	
}

// Handles the adding, removing and formatting of cards in a container
class CardContainer {
	constructor(elem) {
		this.elem = elem;
		this.cards = [];
	}
	
	// Returns the first card that satisfies the predcicate. Does not modify container.
	findCard(predicate){
		for (let i=this.cards.length-1; i>=0; --i)
			if (predicate(this.cards[i]))
				return this.cards[i];
	}
	
	// Returns a list of cards that satisfy the predicate. Does not modify container.
	findCards(predicate){
		return this.cards.filter(predicate);
	}
	
	// Returns a list of up to n cards that satisfy the predicate. Does not modify container.
	// Game-logic callers pass GameRNG.game so both clients agree in online games.
	findCardsRandom(predicate, n, rng){
		let valid = predicate ? this.cards.filter(predicate) : this.cards;
		if (valid.length === 0)
			return [];
		const pick = max => rng ? rng.int(max) : randomInt(max);
		if (!n || n === 1)
			return [valid[pick(valid.length)]];
		let out = [];
		for (let i=Math.min(n, valid.length); i>0 ; --i){
			let index = pick(valid.length);
			out.push( valid.splice(index,1)[0] );
		}
		return out;
	}
	
	// Removes and returns a list of cards that satisy the predicate.
	getCards(predicate){
		return this.cards.reduce((a,c,i) => ( predicate(c,i)?[i]:[] ).concat(a), []).map( i => this.removeCard(i));
	}
	
	// Removes and returns a card that satisfies the predicate.
	getCard(predicate) {
		for (let i=this.cards.length-1; i>=0; --i)
			if (predicate(this.cards[i]))
				return this.removeCard(i);
	}
	
	// Removes and returns any cards up to n that satisfy the predicate.
	getCardsRandom(predicate, n) {
		return this.findCardsRandom(predicate, n).map( c => this.removeCard(c) );
	}
	
	// Adds a card to the container along with its associated HTML element.
	addCard(card, index){
		if (!card)
			return;
		index = index ? clamp(0, this.cards.length, index) : 0;
		this.cards.splice(index, 0, card);
		this.addCardElement(card, index);
		this.resize();
	}
	
	// Removes a card from the container along with its associated HTML element.
	removeCard(card, index){
		if (this.cards.length === 0)
			throw "Cannot draw from empty " + this.constructor.name;
		const i = isNumber(card) ? card : this.cards.indexOf(card);
		// splice(-1) would silently remove the last card instead
		if (i < 0 || i >= this.cards.length)
			return undefined;
		card = this.cards.splice(i, 1)[0];
		this.removeCardElement(card, index?index:0);
		this.resize();
		return card;
	}
	
	// Adds a card to a pre-sorted CardContainer
	addCardSorted(card){
		let i = this.getSortedIndex(card);
		this.cards.splice(i, 0, card);
		return i;
	}
	
	// Returns the expected index of a card in a sorted CardContainer
	getSortedIndex(card){
		for (var i=0; i<this.cards.length; ++i)
			if (Card.compare(card, this.cards[i]) < 0)
				break;
		return i;
	}
	
	// Adds a card to a random index of the CardContainer. Decks draw from their
	// player's seeded shuffle stream so both clients shuffle identically online.
	addCardRandom(card){
		this.cards.push(card);
		const rng = this.rngRole ? GameRNG.deckFor(this.rngRole) : null;
		let index = rng ? rng.int(this.cards.length) : randomInt(this.cards.length);
		if (index !== this.cards.length-1) {
			let t = this.cards[this.cards.length-1];
			this.cards[this.cards.length-1] = this.cards[index];
			this.cards[index] = t;
		}
		return index;
	}
	
	// Removes the HTML elemenet associated with the card from this CardContainer
	removeCardElement(card, index){
		if (this.elem)
			this.elem.removeChild(card.elem);
	}
	
	// Adds the HTML elemenet associated with the card to this CardContainer
	addCardElement(card, index){
		if (this.elem){
			if (index === this.cards.length)
				this.elem.appendChild(card.elem);
			else
				this.elem.insertBefore(card.elem, this.elem.children[index]);
		}
	}
	
	// Empty function to be overried by subclasses that resize their content
	resize(){}
	
	// Modifies the margin of card elements inside a row-like container to stack properly
	resizeCardContainer(overlap_count, gap, coef) {
		let n = this.elem.children.length;
		let param = (n < overlap_count) ?  "" + gap+"vw" : defineCardRowMargin(n, coef);
		let children = this.elem.getElementsByClassName("card");
		for (let x of children)
			x.style.marginLeft = x.style.marginRight = param;
		
		function defineCardRowMargin(n, coef = 0){
			return "calc((100% - (4.45vw * " + n + ")) / (2*" +n+ ") - (" +coef+ "vw * " +n+ "))";
		}
	}
	
	// Allows the row to be clicked
	setSelectable(){
		this.elem.classList.add("row-selectable");
	}
	
	// Disallows teh row to be clicked
	clearSelectable() {
		this.elem.classList.remove("row-selectable");
		for (card in this.cards)
			card.elem.classList.add("noclick");
	}
	
	// Returns the container to its default, empty state
	reset() {
		while(this.cards.length)
			this.removeCard(0);
		if (this.elem)
			while(this.elem.firstChild)
				this.elem.removeChild(this.elem.firstChild);
		this.cards = [];
	}
	
}

// Contians all used cards in the order that they were discarded
class Grave extends CardContainer {
	constructor(elem) {
		super(elem)
		// Assigned, not added: each game creates a new Grave on the same element,
		// and an added listener would keep opening previous games' graves
		elem.onclick = () => ui.inspect(this.cards);
	}
	
	// Override
	addCard(card){
		// Summoned Avenger tokens vanish instead of going to the grave, so they
		// can't be revived. Done synchronously: a timed cleanup ran at different
		// moments on each client and desynced online games.
		if (card?.isToken)
			return;
		this.setCardOffset(card, this.cards.length);
		if (card && this.cards.length === 0)
		{
			this.elem.addEventListener('mouseenter', CLICK_EVENT_SFX);
		}
		super.addCard(card, this.cards.length);
	}
	
	// Override
	removeCard(card){
		let n = isNumber(card) ? card : this.cards.indexOf(card);
		if (n > -1 && this.cards.length === 1)
		{
			this.elem.removeEventListener('mouseenter', CLICK_EVENT_SFX);
		}
		return super.removeCard(card, n);
	}
	
	// Override
	removeCardElement(card, index){
		card.elem.style.left = "";
		super.removeCardElement(card, index);
		for (let i=index; i<this.cards.length; ++i){
//			if (!this.cards[i])
//				console.log(i, index, card, this.cards[i]);
			this.setCardOffset(this.cards[i], i);
		}
	}
	
	// Offsets the card element in the deck
	setCardOffset(card, n){
		card.elem.style.left =  -0.03 * n +"vw";
	}

}

// Contains a randomized set of cards to be drawn from
class Deck extends CardContainer {
	constructor(faction, elem){
		super(elem);
		this.faction = faction;
		// the pile element outlives the game: a muster abandoned mid-way leaves its glow on
		elem.classList.remove("muster-source");

		this.counter = document.createElement("div");
		this.counter.classList = "deck-counter center";
		this.counter.appendChild( document.createTextNode(this.cards.length) );
		this.elem.appendChild(this.counter);
	}
	
	// Creates duplicates of cards with a count of more than one, then initializes deck
	initializeFromID(card_id_list, player){
		this.initialize(Card.expandIDCounts(card_id_list), player);
	}
	
	// Populates a this deck with a list of card data and associated those cards with the owner of this deck.
	initialize(card_data_list, player){
		for (let i=0; i<card_data_list.length; ++i) {
			let card = new Card(card_data_list[i], player);
			this.addCardRandom(card);
			this.addCardElement();
		}
		this.resize();
	}
	
	// Override
	addCard(card){
		this.addCardRandom(card);
		this.addCardElement();
		this.resize();
	}
	
	// Sends the top card to the passed hand. The card is removed synchronously
	// (before any animation) so that concurrent draws each take a unique card.
	async draw(hand){
		const card = this.removeCard(0);
		if (hand === player_op.hand) {
			hand.addCard(card);
		} else {
			const session = game.session;
			await translateTo(card, this, hand);
			if (session !== game.session)
				return abandon();
			hand.addCard(card);
		}
	}
	
	// Puts a card under the deck: the last one to be drawn
	addCardBottom(card){
		this.cards.push(card);
		this.addCardElement();
		this.resize();
	}
	
	// Sends the top card to the container and puts the given card from the
	// container under the deck. Drawing first keeps it from coming straight back.
	// NOTE: Used only in mulligan and adds card out of order
	swap(container, card){
		if (!card)
			return;
		const index = container.cards.indexOf(card);
		// Matches recorded before redrawn cards went under the deck only replay
		// the same with the shuffle they were played with
		if (mp.replay?.oldRedraw) {
			this.addCard(container.removeCard(card));
			container.addCard(this.removeCard(0), index);
			return;
		}
		if (this.cards.length === 0)
			return;
		const redrawn = container.removeCard(card);
		const drawnCard = this.removeCard(0);
		this.addCardBottom(redrawn);
		container.addCard(drawnCard, index);
	}
	
	// Override
	addCardElement() {
		let elem = document.createElement("div");
		elem.classList.add("deck-card");
		elem.style.backgroundImage = iconURL("deck_back_" + this.faction, "jpg");
		this.setCardOffset(elem, this.cards.length-1);
		this.elem.insertBefore(elem, this.counter);
	}
	
	// Override
	removeCardElement(){
		this.elem.removeChild(this.elem.children[this.cards.length]).style.left = "";
	}
	
	// Offsets the card element in the deck
	setCardOffset(elem, n){
		elem.style.left =  -0.03 * n +"vw";
	}
	
	// Override
	resize(){
		this.counter.innerHTML = this.cards.length;
		this.setCardOffset(this.counter, this.cards.length);
	}
	
	// Override
	reset() {
		super.reset();
		this.elem.appendChild(this.counter);
	}
}

// Hand used by computer AI. Has an offscreen HTML element for card transitions.
class HandAI extends CardContainer {
	constructor() {
		super(undefined);
		this.counter = document.getElementById("hand-count-op"); 
		this.hidden_elem = document.getElementById("hand-op");
	}
	resize() {this.counter.innerHTML = this.cards.length; }
}

// Hand used by current player
class Hand extends CardContainer {
	constructor(elem){
		super(elem);
		this.counter = document.getElementById("hand-count-me");
	}
	
	// Override
	addCard(card, index){
		const sortedIndex = this.getSortedIndex(card);
		if (!index)
			index = this.addCardSorted(card);
		else
			super.addCard(card, index);
		this.addCardElement(card, sortedIndex);
		this.resize();
	}
	
	// Override
	resize() {
		this.counter.innerHTML = this.cards.length;
		this.resizeCardContainer(11, 0.075, .00225);
	}
}

// Contains active cards and effects. Calculates the current score of each card and the row.
class Row extends CardContainer {
	constructor(elem) {
		super(elem?.getElementsByClassName("row-cards")[0]);
		this.type = elem?.getAttribute('data-row');
		this.elem_parent = elem;
		this.elem_special = elem?.getElementsByClassName("row-special")[0];
		this.special = null;
		this.total = 0;
		this.effects = {weather:false, halfWeather: false, bond: {}, morale: 0, horn: 0, mardroeme: 0};
		this.elem?.addEventListener("click", () => ui.selectRow(this), true);
		this.elem_special?.addEventListener("click", () => ui.selectRow(this), false, true);
	}
	
	// Returns a copy of the row
	getVirtualCopy(predicate = c=>true)
	{
		const copy = new Row(null);
		copy.type = this.type;
		copy.effects = {...this.effects};
		copy.effects.bond = {...this.effects.bond};
		copy.cards = this.cards.filter(predicate);
		// remove status of filtered out cards
		this.cards.filter(c=>!predicate(c)).forEach(c=>copy.updateState(c, false));
		return copy;
	}
	
	// Override
	async addCard(card) {
		const session = game.session;
		if (card.isSpecial()) {
			this.special = card;
			this.elem_special.appendChild(card.elem);
		} else {
			let index = this.addCardSorted(card);
			this.addCardElement(card, index);
			this.resize();
			await this.playPlacementAudio(card);
			if (session !== game.session)
				return abandon();
		}
		this.updateState(card, true);
		game.placedEffectsActive = true;
		for (let x of card.placed) {
			await x(card, this);
			// a placed ability (muster, spy draws...) must not run on, or score,
			// the next game's board if this one was left meanwhile
			if (session !== game.session)
				return abandon();
		}
		game.placedEffectsActive = false;
		card.elem.classList.add("noclick");
		await sleep(600);
		if (session !== game.session)
			return abandon();
		this.updateScore();
	}

	async playPlacementAudio(card)
	{
		let key;
		if (card.abilities.includes('spy') || card.abilities.includes('vildkarrl'))
			return;
		else if (card.abilities.includes('berserker') && this.effects.mardroeme >= 1)
			return;
		else if (card.abilities.includes('decoy'))
			key = 'decoy';
		else if (card.isHero())
		{
			key = "hero";
		}
		else
		{
			switch(this.type)
			{
				case "siege":
					key = "common_siege"; break;
				case "ranged":
					key = "common_ranged"; break;
				case "close":
					key = "common_close"; break;
				default:
					return;
			}
		}
		if (key)
		{
			return await AudioManager.playSFX(key, DURATION_CARD_PLACEMENT, true);
		}
	}
	
	// Override
	removeCard(card) {
		card = isNumber(card) ? card === -1 ? this.special : this.cards[card] : card;
		if (card.isSpecial()) {
			this.special = null;
			this.elem_special.removeChild(card.elem);
		} else {
			if (!super.removeCard(card))
				return;
			card.resetPower();
		}
		this.updateState(card, false);
		// Clearing the board between games isn't a card leaving the battlefield:
		// Avengers would summon their tokens onto the next game's board
		if (!this.resetting)
			for (let x of card.removed) {
				const p = x(card);
				if (p instanceof Promise)
					game.pendingRemovals.push(p);
			}
		this.updateScore();
		return card;
	}
	
	// Override
	removeCardElement(card, index) {
		super.removeCardElement(card, index);
		let x = card.elem;
		x.style.marginLeft = x.style.marginRight = "";
		x.classList.remove("noclick");
	}
	
	// Updates a card's effect on the row
	updateState(card, activate){
		for (let x of card.abilities){
			switch (x) {
				case "morale":
				case "horn":
				case "mardroeme": this.effects[x]+= activate ? 1 : -1; break;
				case "bond": 
					if (!this.effects.bond[card.id()])
						this.effects.bond[card.id()] = 0;
					this.effects.bond[card.id()] += activate ? 1 : -1;
					break;
			}
		}
	}
	
	// Activates weather effect and visuals
	addOverlay(overlay){
		this.effects.weather = true;
		const elem = this.elem_parent.getElementsByClassName("row-weather")[0];
		elem.classList.add(overlay);
		fadeIn(elem, 500);
		this.updateScore();
	}
	
	// Deactivates weather effect and visuals
	removeOverlay(overlay){
		this.effects.weather = false;
		const elem = this.elem_parent.getElementsByClassName("row-weather")[0];
		fadeOut(elem, 500).then(() => elem.classList.remove(overlay));	
		this.updateScore();
	}
	
	// Override
	resize(){
		this.resizeCardContainer(10, 0.075, .00325);
	}
	
	// Updates the row's score by summing the current power of its cards
	updateScore() {
		let total = 0;
		for (let card of this.cards) {
			total += this.cardScore(card);
		}
		let player = this.elem_parent.parentElement.id === "field-op" ? player_op : player_me;
		player.updateTotal(total - this.total);
		this.total = total;
		this.elem_parent.getElementsByClassName("row-score")[0].innerHTML = this.total;
	}
	
	// Calculates and set the card's current power
	cardScore(card){
		let total = this.calcCardScore(card);
		card.setPower(total);
		return total;
	}

	// Calculate total row score without updating
	calcScore()
	{
		return this.cards.reduce((sum, card) => sum + this.calcCardScore(card), 0);
	}
	
	// Calculates the current power of a card affected by row affects
	calcCardScore(card) {
		if (card.abilities.includes("decoy"))
			return 0;
		let total = card.basePower;
		if (card.hero)
			return total;
		if (this.effects.weather)
		{
			// King Bran halves weather's effect; it must never be harsher than normal weather (1)
			const weatherMin = this.effects.halfWeather ? Math.max(1, Math.floor(total/2)) : 1;
			total = Math.min(weatherMin, total);
		}
		if (game.doubleSpyPower && card.abilities.includes("spy"))
			total *= 2;
		let bond = this.effects.bond[card.id()];
		if (isNumber(bond) && bond > 1)
			total *= Number(bond);
		total += Math.max(0, this.effects.morale + (card.abilities.includes("morale") ? -1 : 0 ));
		if (this.effects.horn - (card.abilities.includes("horn") ? 1 : 0) >  0 )
			total *= 2;
		return total;
	}
	
	// Applies a temporary leader horn affect that is removed at the end of the round
	async leaderHorn(){
		if (this.special !== null)
			return;
		let horn = new Card(card_dict[5], null);
		await this.addCard(horn);
		game.roundEnd.push( () => this.removeCard(horn) );
	}
	
	// Applies a local scorch effect to this row
	async scorch() {
		if (this.total >= 10)
			await Promise.all( this.maxUnits().map( async c => {
				await c.animate("scorch", true, false);
				await board.toGrave(c, this);
			}));
	}
	
	// Removes all cards and effects from this row
	async clear() {
		const toGrave  = this.cards.filter(c => !c.noRemove);
		if (this.special != null)
			toGrave.push(this.special);
		await Promise.all(toGrave.map(async c => await board.toGrave(c, this)));
	}

	// Returns all regular unit cards with the heighest power
	maxUnits(){
		let max = [];
		for (let i=0; i<this.cards.length; ++i){
			let card = this.cards[i];
			if (!card.isUnit())
				continue;
			if (!max[0] || max[0].power < card.power)
				max = [card];
			else if (max[0].power === card.power)
				max.push(card);
		}
		return max;
	}
	
	// Override
	reset(){
		this.resetting = true;
		super.reset();
		while(this.special)
			this.removeCard(this.special);
		this.resetting = false;
		while(this.elem_special.firstChild)
			this.elem_special.removeChild(this.elem_special.firstChild);
		this.total = 0;
		this.elem_parent.getElementsByClassName("row-score")[0].innerHTML = 0;
		//["rain","fog","frost"].forEach( w => this.removeOverlay(w) );
		this.effects = {weather:false, bond: {}, morale: 0, horn: 0, mardroeme: 0};
	}
}

// Handles how weather effects are added and removed
class Weather extends CardContainer {
	constructor(elem) {
		super(document.getElementById("weather"));
		this.types = {
			rain: {name:"rain", count: 0, rows: []},
			fog: {name:"fog", count: 0, rows: []},
			frost: {name:"frost", count: 0, rows: []}
		}
		let i=0;
		for (let key of Object.keys(this.types))
			this.types[key].rows = [board.row[i], board.row[5-i++]];
		
		this.elem.addEventListener("click",() => ui.selectRow(this), false);
	}
	
	// Adds a card if unique and clears all weather if 'clear weather' card added
	async addCard(card) {
		const isDuplicate = !!this.cards.find(c => c.name === card.name);
		super.addCard(card);
		AudioManager.playSFX(card.audio);
		card.elem.classList.add("noclick");
		if (card.name === "Clear Weather"){
			// TODO Sunlight animation
			const session = game.session;
			await sleep(500);
			if (session !== game.session)
				return abandon();
			this.clearWeather();
		} else {
			this.changeWeather(card, x => ++this.types[x].count === 1, (r,t) => r.addOverlay(t.name));
			if (isDuplicate)
			{
				await sleep(750);
				await board.toGrave(card, this);
			}
		}
		await sleep(1000);
	}
	
	// Override
	removeCard(card){
		card = super.removeCard(card);
		if (!card)
			return card;
		card.elem.classList.remove("noclick");
		this.changeWeather(card, x => --this.types[x].count === 0, (r,t) => r.removeOverlay(t.name));
		return card;
	}
	
	// Checks if a card's abilities are a weather type. If the predicate is met, perfom the action
	// on the type's associated rows
	changeWeather(card, predicate, action) {
		for (let x of card.abilities) {
			if (x in this.types && predicate(x)){
				for (let r of this.types[x].rows)
					action(r, this.types[x]);
			}
		}
	}
	
	// Removes all weather effects and cards
	async clearWeather() {
		await Promise.all(this.cards.map((c,i)=>this.cards[this.cards.length-i-1]).map(async c => await board.toGrave(c, this)));
	}
	
	// Override
	resize() {
		this.resizeCardContainer(4, 0.075, .045);
	}
	
	// Override
	reset(){
		super.reset();
		Object.keys(this.types).map(t => this.types[t].count = 0);
	}
}

// 
class Board {
	constructor() {
		this.op_score = 0;
		this.me_score = 0;
		this.row = [];
		for (let x=0; x<6; ++x) {
			let elem = document.getElementById( (x<3)?"field-op":"field-me" ).children[x%3];
			this.row[x] = new Row(elem);
		}
	}
	
	// Get the opponent of this Player
	opponent(player){
		return player === player_me ? player_op : player_me;
	}
	
	// Sends and translates a card from the source to the Deck of the card's holder
	async toDeck(card, source){
		await this.moveTo(card, "deck", source);
	}
	
	// Sends and translates a card from the source to the Grave of the card's holder
	async toGrave(card, source){
		await this.moveTo(card, "grave", source);
	}

	// Sends and translates a card from the source to the Hand of the card's holder
	async toHand(card, source) {
		await this.moveTo(card, "hand", source);
	}

	// Sends and translates a card from the source to Weather
	async toWeather(card, source) {
		await this.moveTo(card, weather, source);
	}
	
	// Sends and translates a card from the source to the Deck of the card's combat row
	async toRow(card, source) {
		let row = card.row;
		if (row === "agile")
		{
			if (card.holder.controller instanceof ControllerAI)
			{
				row = card.holder.controller.determineAgileRow(card).type;
			}
			else
			{
				row = "close";
			}
		}
		await this.moveTo(card, row, source);
	}
	
	// Sends and translates a card from the source to a specified row name or CardContainer
	async moveTo(card, dest, source) {
		if (isString(dest))
			dest = this.getRow(card, dest);
		const session = game.session;
		await translateTo(card, source ? source : null, dest);
		// the game was left mid-animation: don't move cards on the next game's board
		if (session !== game.session)
			return abandon();
		const moved = source ? source.removeCard(card) : card;
		if (!moved)
			return console.error("moveTo: " + card.name + " is no longer in its source");
		await dest.addCard(moved);
	}
	
	// Sends and translates a card from the source to a row name associated with the passed player
	async addCardToRow(card, row_name, player, source) {
		let row = this.getRow(card, row_name, player);
		const session = game.session;
		await translateTo(card, source, row);
		if (session !== game.session)
			return abandon();
		await row.addCard(card);
	}
	
	// Translates a card from its source onto a row, resolving as soon as it is on the
	// row rather than after its placement effects. Those are returned as a promise
	// (wrapped, so awaiting this doesn't wait on them), letting the next card set
	// off while this one's effects run.
	async landOnRow(card, row_name, player, source) {
		let row = this.getRow(card, row_name, player);
		const session = game.session;
		await translateTo(card, source, row);
		if (session !== game.session)
			return abandon();
		const moved = source.removeCard(card);
		if (!moved)
			return console.error("landOnRow: " + card.name + " is no longer in its source");
		return { placed: row.addCard(moved) };
	}
	
	// Returns the CardCard associated with the row name that the card would be sent to
	getRow(card, row_name, player){
		player = player ? player : card ? card.holder : player_me;
		let isMe = player === player_me;
		let isSpy = card.abilities.includes("spy");
		switch (row_name) {
			case "weather": return weather; break;
			case "close":  return this.row[ isMe^isSpy ? 3 : 2];
			case "ranged": return this.row[ isMe^isSpy ? 4 : 1];
			case "siege":  return this.row[ isMe^isSpy ? 5 : 0];
			case "grave": return player.grave;
			case "deck": return player.deck;
			case "hand": return player.hand;
			default: console.error( card.name + " sent to incorrect row \"" +row_name+ "\" by " +card.holder.name );
		}
	}
	
	// Updates which player currently is in the lead
	updateLeader() {
		let dif = player_me.total - player_op.total;
		player_me.setWinning(dif > 0);
		player_op.setWinning(dif < 0);
	}

	// Returns the given player's rows in canonical [close, ranged, siege] order
	playerRows(player) {
		const indices = player === player_me ? [3, 4, 5] : [2, 1, 0];
		return indices.map(i => this.row[i]);
	}

	// Returns all six rows in a perspective-independent order (host's rows
	// first), so that iteration effects fill graves identically on both clients
	orderedRows() {
		return this.playerRows(mp.playerOf("host")).concat(this.playerRows(mp.playerOf("guest")));
	}

	async clearRound()
	{
		await Promise.all([
			await weather.clearWeather(),
			...this.orderedRows().map(async row => await row.clear())
		]);
		await game.settleRemovals();
	}
}


class GameStateEnum extends Enum {};
const GameState = Object.freeze({
	CUSTOMIZE: new GameStateEnum(0),
	PLAYING: new GameStateEnum(10),
	END_SCREEN: new GameStateEnum(100)
});

class Game {
	constructor() {
		this.endScreen = document.getElementById("end-screen");
		this.customize_elem = document.getElementById("end-customize");
		this.rematch_elem = document.getElementById("end-rematch");
		this.newGame_elem = document.getElementById("end-newgame");
		this.playAgain_elem = document.getElementById("end-playagain");
		this.playAgainWrap_elem = document.getElementById("end-playagain-wrap");
		this.rematchStatus_elem = document.getElementById("rematch-status");
		this.leave_elem = document.getElementById("end-leave");
		this.customize_elem.addEventListener("click", () => this.returnToCustomization(), false);
		this.rematch_elem.addEventListener("click", () => this.rematchGame(), false);
		this.newGame_elem.addEventListener("click", () => this.newOpponentGame(), false);
		// Online-only: rematch with the same decks (mutual ready-up) and leave
		this.playAgain_elem.addEventListener("click", () => lobby.toggleRematch(), false);
		this.leave_elem.addEventListener("click", () => lobby.leaveFromEndScreen(), false);
		this.replayExit_elem = document.getElementById("end-replay-exit");
		this.replayExit_elem.addEventListener("click", () => ReplayUI.exit(), false);
		// Closing the results uncovers the final board; Escape or the exit
		// button brings them back
		this.exit_elem = document.getElementById("exit-game");
		document.getElementById("end-close").addEventListener("click", () => this.hideEndScreen(), false);
		document.getElementById("end-menu").addEventListener("click", () => this.toMainMenu(), false);
		this.viewingBoard = false;
		this.state = GameState.CUSTOMIZE;
		this.reset();
	}
	
	reset() {
		this.firstPlayer = null;
		this.currPlayer = null;
		
		this.gameStart = [];
		this.roundStart = [];
		this.roundEnd = [];
		this.turnStart = [];
		this.turnEnd = [];
		
		this.roundCount = 0;
		this.roundHistory = [];
		
		this.randomRespawn = false;
		this.doubleSpyPower = false;

		this.placedEffectsActive = false; //TODO replace with propper game state
		this.pendingRemovals = []; // in-flight 'removed' effects, e.g. Avenger summons

		if (this.viewingBoard)
			this.setViewingBoard(false);
		if (typeof Replay !== "undefined")
			Replay.detach();

		// Anything still waiting on the previous game (open or queued card
		// pickers, a row choice, the AI's turn) checks this and is abandoned.
		if (this.session !== undefined) {
			ui.carousels = [];
			if (Carousel.curr) {
				Carousel.curr.cancelled = true;
				Carousel.curr.exit();
			}
			if (ui.previewCard)
				ui.hidePreview();
		}
		this.session = (this.session || 0) + 1;
		
		weather.reset();
		board.row.forEach(r => r.reset());
	}
	
	// Sets up player faction abilities and psasive leader abilities
	initPlayers(p1, p2){
		// Online, both clients must register game effects in the same order
		// even though player_me/player_op identities are swapped between them
		if (mp.lockstep && p1 !== mp.playerOf("host")) {
			const t = p1;
			p1 = p2;
			p2 = t;
		}
		let l1 = ability_dict[p1.leader.abilities[0]];
		let l2 = ability_dict[p2.leader.abilities[0]];
		if (l1 === ability_dict["emhyr_whiteflame"] || l2 === ability_dict["emhyr_whiteflame"]){
			p1.disableLeader();
			p2.disableLeader();
		} else {
			initLeader(p1, l1);
			initLeader(p2, l2);
		}
		if (p1.deck.faction === p2.deck.faction && p1.deck.faction === "scoiatael")
			return;
		initFaction(p1);
		initFaction(p2);
		
		function initLeader(player, leader){
			if (leader.placed)
				leader.placed(player.leader);
			Object.keys(leader).filter(key => game[key]).map(key => game[key].push(leader[key]));
		}
		
		function initFaction(player){
			if (factions[player.deck.faction] && factions[player.deck.faction].factionAbility)
				factions[player.deck.faction].factionAbility(player);
		}
	}

	isPlaying()
	{
		return this.state === GameState.PLAYING;
	}

	setState(newState)
	{
		if (!(newState instanceof GameStateEnum) || this.state === newState)
			return;
		const oldState = this.state;
		this.state = newState;
		EventManager.gameStateChanged.dispatch(oldState, newState);
	}
	
	// Sets initializes player abilities, player hands and redraw
	async startGame() {
		const session = this.session;
		EventManager.gameOpened.dispatch();
		if (!mp.active && !mp.replay) Net.trackEvent("sp-game-started");
		MatchHistory.begin();
		this.initPlayers(player_me, player_op);
		this.setState(GameState.PLAYING);
		AudioManager.playSFX('game_opening');
		await this.runEffects(this.gameStart);
		if (session !== this.session)
			return;
		await this.coinToss();
		if (session !== this.session)
			return;
		AudioManager.playSFX('redraw');
		await Promise.all([...Array(10).keys()].map( async () => {
			await player_me.deck.draw(player_me.hand);
			await player_op.deck.draw(player_op.hand);
		}));
		if (session !== this.session)
			return;
		AudioManager.playSFX("game_start");
		await this.initialRedraw();
		if (session !== this.session)
			return;
		this.currPlayer = this.firstPlayer;
		this.startRound();
	}
	
	// Simulated coin toss to determine who starts game. Uses the shared seeded
	// stream, expressed in host/guest terms so both clients agree online.
	async coinToss(){
		if (this.firstPlayer)
			return;
		this.firstPlayer = GameRNG.game.coin() ? mp.playerOf("host") : mp.playerOf("guest");
		await ui.notification(this.firstPlayer.tag + "-coin", 1200);
	}
	
	// Allows the player to swap out up to two cards from their iniitial hand.
	// Online, both players redraw simultaneously and the round only starts
	// once the local carousel is closed AND the remote picks have all arrived.
	async initialRedraw(){
		if (mp.lockstep) {
			let opRedrawDone = false;
			await Promise.all([
				ui.queueSyncedCarousel(player_me, player_me.hand, 2, async (c, i) => {
					AudioManager.playSFX('redraw');
					await player_me.deck.swap(c, c.cards[i]);
				}, c => true, false, true, I18N.t("game.redrawTitle"), true)
					.then(() => {
						ui.enablePlayer(false); // no acting while the opponent finishes
						// We are done but the opponent still is: tell the player why
						// the game appears to pause instead of leaving a blank board.
						// Not in a replay, nor once the opponent has left.
						if (!opRedrawDone && mp.active)
							ui.showNotification("op-redraw");
					}),
				ui.queueSyncedCarousel(player_op, player_op.hand, 2, async (c, i) => {
					await player_op.deck.swap(c, c.cards[i]);
				}, c => true, false, true)
					.then(() => { opRedrawDone = true; })
			]);
			await ui.hideNotification();
		} else {
			for (let i=0; i< 2; i++)
				player_op.controller.redraw();
			// Synced only so the picks are recorded (and fed back in a replay)
			await ui.queueSyncedCarousel(player_me, player_me.hand, 2, async (c, i) => {
				AudioManager.playSFX('redraw');
				await player_me.deck.swap(c, c.cards[i]);
			}, c => true, false, true, I18N.t("game.redrawTitle"), true);
		}
		ui.enablePlayer(false);
	}
	
	// Initiates a new round of the game
	async startRound(){
		const session = this.session;
		this.firstPlayer = this.currPlayer;
		this.roundCount++;
		EventManager.roundStarted.dispatch(this.roundCount, this.currPlayer);
		if (this.roundCount === 1)
			AudioManager.playSFX("round1_start");
		await this.runEffects(this.roundStart);
		
		if ( !player_me.canPlay() )
			player_me.setPassed(true);
		if ( !player_op.canPlay() )
			player_op.setPassed(true);
		
		if (player_op.passed && player_me.passed)
			return this.endRound();
		
		if (this.currPlayer.passed)
			this.currPlayer = this.currPlayer.opponent();
		
		await ui.notification("round-start", 1200);
		if (session !== this.session)
			return;
		AudioManager.playSFX(this.currPlayer === player_me ? "turn_me" : "turn_op");
		await ui.notification(this.currPlayer.tag + "-turn", 1200);
		if (session !== this.session)
			return;
		this.startTurn();
	}
	
	// Starts a new turn. Enables client interraction in client's turn.
	async startTurn() {
		const session = this.session;
		// A replay can pause or stop seeking before each move
		if (mp.replay) {
			await mp.replay.gate("turn");
			if (session !== this.session)
				return;
		}
		await this.runEffects(this.turnStart);
		if (session !== this.session)
			return;
		ui.enablePlayer(this.currPlayer === player_me && !mp.isRemote(player_me));
		this.currPlayer.startTurn();
	}
	
	// Waits for 'removed' effects (Avenger summons) that are still resolving
	async settleRemovals() {
		while (this.pendingRemovals.length)
			await Promise.all(this.pendingRemovals.splice(0));
	}

	// Ends the current turn and may end round. Disables client interraction in client's turn.
	async endTurn() {
		const session = this.session;
		if (this.currPlayer === player_me)
			ui.enablePlayer(false);
		await this.runEffects(this.turnEnd);
		// Online, the state checksum below must include the summoned token
		await this.settleRemovals();
		// A turn ending late, after the match already ended, must not start
		// another turn on the board kept for viewing
		if (session !== this.session || this.state !== GameState.PLAYING)
			return;
		// Desync safety net: the player who just acted sends a state checksum,
		// the other client verifies it against its own simulation. Every turn's
		// checksum is also recorded, and a replay checks it against the recording.
		if (mp.replay) {
			if (!mp.replay.checkSum(mp.checksum()))
				return mp.desync();
		} else if (mp.active && this.currPlayer !== player_me) {
			const m = await mp.next(mp.roleOf(this.currPlayer), "sum");
			if (!mp.active)
				return;
			if (m.h !== mp.checksum())
				return mp.desync();
			MatchLog.sum(m.h);
		} else {
			const sum = mp.checksum();
			MatchLog.sum(sum);
			if (mp.active)
				mp.send({t: "sum", h: sum});
		}
		if (this.currPlayer.passed)
			await ui.notification(this.currPlayer.tag + "-pass", 1200);
		if (session !== this.session)
			return;
		if (player_op.passed && player_me.passed)
			this.endRound();
		else
		{
			if (!this.currPlayer.opponent().passed)
			{
				this.currPlayer = this.currPlayer.opponent();
				AudioManager.playSFX(this.currPlayer === player_me ? "turn_me" : "turn_op");
				await ui.notification(this.currPlayer.tag + "-turn", 1200);
				if (session !== this.session)
					return;
			}
			await this.startTurn();
		}
	}
	
	// Ends the round and may end the game. Determines final scores and the round winner.
	async endRound() {
		const session = this.session;
		let dif = player_me.total - player_op.total;
		if (dif === 0) {
			let nilf_me = player_me.deck.faction === "nilfgaard", nilf_op = player_op.deck.faction === "nilfgaard";
			dif = nilf_me ^ nilf_op ? nilf_me ? 1 : -1 : 0;
		}
		let winner = dif > 0 ? player_me : dif < 0 ? player_op : null;
		let verdict = {winner: winner, score_me: player_me.total, score_op: player_op.total}
		this.roundHistory.push(verdict);
		// ...and on the round's final board, exactly as it was scored
		if (mp.replay) {
			await mp.replay.gate("roundEnd");
			if (session !== this.session)
				return;
		}
		// Losing a round costs a gem (both lose one on a draw); the last gem ends the match
		const gameOver = (dif <= 0 && player_me.health <= 1) || (dif >= 0 && player_op.health <= 1);
		
		// Round-end effects only prepare the next round (a leader's horn wearing
		// off, Monsters keeping a card). After the last round they would change
		// the board kept for viewing, so it no longer matched the final score.
		if (!gameOver) {
			await this.runEffects(this.roundEnd);
			if (session !== this.session)
				return;
		}
		
		player_me.endRound( dif > 0);
		player_op.endRound( dif < 0);
		
		let notificationKey = "";
		if (dif > 0)
		{
			AudioManager.playSFX("round_win");
			notificationKey = "win-round";
		}	
		else if (dif < 0)
		{
			AudioManager.playSFX("round_lose");
			notificationKey = "lose-round";
		}
		else
		{
			AudioManager.playSFX("round_lose");
			notificationKey = "draw-round";
		}

		// The last round's board stays on the table so it can be looked at after
		// the match; game.reset() clears it before the next one
		await Promise.all([
			gameOver ? undefined : await board.clearRound(),
			await ui.notification(notificationKey, 1200)
		]);
		if (session !== this.session)
			return;

		EventManager.roundEnded.dispatch(this.roundCount, player_me.total, player_op.total);
		MatchHistory.roundEnded();
		if (gameOver) {
			// Decided now: leaving during the pause below mustn't count as leaving
			MatchHistory.finish(this.matchResult());
			// A moment on the final board before the results cover it
			await sleep(1500);
			if (session !== this.session)
				return;
			this.endGame();
		}
		else
		{
			this.currPlayer = dif < 0 ? player_op : dif > 0 ? player_me : this.firstPlayer;
			this.startRound();
		}
	}
	
	// The local player's result once a player is out of gems
	matchResult() {
		return player_op.health <= 0 && player_me.health <= 0 ? "draw" : player_op.health === 0 ? "win" : "lose";
	}

	// Sets up and displays the end-game screen
	async endGame() {
		if (mp.replay)
			mp.replay.finish("done");
		else
			Net.trackEvent(mp.active ? "mp-game-completed" : "sp-game-finished");
		MatchHistory.finish(this.matchResult());
		let endScreen = document.getElementById("end-screen");
		let rows = endScreen.getElementsByTagName("tr");
		rows[1].children[0].textContent = player_me.name;
		rows[2].children[0].textContent = player_op.name;
		
		for (let i=1; i<4; ++i) {
			let round = this.roundHistory[i-1];
			rows[1].children[i].innerHTML = round ? round.score_me : 0;
			rows[1].children[i].style.color = round && round.winner === player_me ? "goldenrod" : "";
			
			rows[2].children[i].innerHTML = round ? round.score_op : 0;
			rows[2].children[i].style.color = round && round.winner === player_op ? "goldenrod" : "";
		}
		
		// Offline: rematch-with-same-decks / new-AI-opponent. Online: a networked
		// Play Again (mutual ready-up, same decks) and Leave (disconnect) instead.
		// A replay's results only lead out of the replay
		const replay = !!mp.replay;
		this.customize_elem.classList.toggle("hide", replay);
		this.replayExit_elem.classList.toggle("hide", !replay);
		this.rematch_elem.classList.toggle("hide", mp.active || replay);
		this.newGame_elem.classList.toggle("hide", mp.active || replay);
		this.playAgainWrap_elem.classList.toggle("hide", !mp.active || replay);
		this.leave_elem.classList.toggle("hide", !mp.active || replay);
		if (mp.active)
			this.updateRematchButton();

		endScreen.children[0].className = "";
		if (player_op.health <= 0 && player_me.health <= 0) {
			AudioManager.playSFX("game_lose");
			endScreen.children[0].classList.add("end-draw");
		} else if (player_op.health === 0){
			AudioManager.playSFX("game_win");
			endScreen.children[0].classList.add("end-win");
		} else {
			AudioManager.playSFX("game_lose");
			endScreen.children[0].classList.add("end-lose");
		}
		
		// Nobody's turn any more
		this.currPlayer = null;
		ui.closeInspection();
		fadeIn(endScreen, 300);
		ui.enablePlayer(true);
		this.setState(GameState.END_SCREEN);
	}

	// Reflects the shared ready-up state on the online "Play Again" button. The
	// label stays put; the line beneath it reports where both players stand.
	updateRematchButton() {
		const btn = this.playAgain_elem;
		const status = this.rematchStatus_elem;
		if (!btn || !status)
			return;
		btn.classList.toggle("rematch-waiting", lobby.localReady);
		btn.classList.toggle("rematch-wanted", lobby.remoteReady && !lobby.localReady);

		const show = lobby.localReady || lobby.remoteReady || lobby.remoteCustomizing;
		status.classList.toggle("hide", !show);
		if (!show) {
			status.textContent = "";
			return;
		}
		const line1 = document.createElement("span");
		line1.textContent = lobby.localReady ? I18N.t("lobby.youReady") : I18N.t("lobby.youNotReady");
		const line2 = document.createElement("span");
		line2.textContent = lobby.remoteCustomizing ? I18N.t("lobby.oppCustomizing")
			: lobby.remoteReady ? I18N.t("lobby.oppReady") : I18N.t("lobby.oppNotReady");
		status.replaceChildren(line1, line2);
	}

	// The results' X: straight back to the main menu. Online that leaves the
	// room like Leave; a replay goes back to the match history.
	toMainMenu() {
		if (mp.replay)
			return ReplayUI.exit();
		if (lobby.inMultiplayer || lobby.leaveAfterNotice)
			return lobby.leaveFromEndScreen();
		this.returnToCustomization();
		lobby.statusElem.classList.add("hide");
		lobby.showMenu();
	}

	// Hides the results to look at the final board
	hideEndScreen() {
		if (this.state !== GameState.END_SCREEN || this.viewingBoard)
			return;
		this.setViewingBoard(true);
		this.endScreen.classList.add("hide");
	}

	// Brings the results back over the final board
	showEndScreen() {
		if (!this.viewingBoard)
			return;
		this.setViewingBoard(false);
		this.endScreen.style.opacity = 1;
		this.endScreen.classList.remove("hide");
	}

	setViewingBoard(viewing) {
		this.viewingBoard = viewing;
		// Kept in data-i18n-datatitle too, so a language switch keeps the right label
		const key = viewing ? "game.backToResults" : "game.exitGame";
		this.exit_elem.setAttribute("data-i18n-datatitle", key);
		this.exit_elem.setAttribute("data-title", I18N.t(key));
	}

	exitGame()
	{
		if (this.viewingBoard && !Popup.curr) {
			Carousel.curr?.cancel();
			return this.showEndScreen();
		}
		// Leaving a replay needs no confirmation
		if (mp.replay && !Popup.curr)
			return ReplayUI.exit();
		// The end screen has its own Customize/Rematch/Leave buttons
		if (Popup.curr || this.state === GameState.END_SCREEN) return;
		AudioManager.playSFX('warning');
		ui.popup(
			// Decided on close, not open: the turn may have changed meanwhile
			I18N.t("game.resume"), ()=>{ ui.enablePlayer(this.playerCanAct()); },
			I18N.t("game.exit"), ()=>this.returnToCustomization(),
			I18N.t("game.quitTitle"), I18N.t("game.quitBody")
		);
	}
	
	// Whether the local player should currently be able to click the board
	playerCanAct() {
		return (this.currPlayer === player_me && player_me.awaitingAction) || (!!Carousel.curr && !Carousel.curr.bInspect) || this.placedEffectsActive;
	}
	
	// Returns the client to the deck customization screen
	returnToCustomization(){
		// Leaving a match in progress counts as a defeat
		if (this.state === GameState.PLAYING)
			MatchHistory.finish("left");
		this.reset();
		player_me.reset();
		player_op.reset();
		EventManager.customizationOpened.dispatch();
		this.endScreen.classList.add("hide");
		document.getElementById("deck-customization").classList.remove("hide");
		AudioManager.playSFX('menu_opening');
		this.setState(GameState.CUSTOMIZE);
	}

	newOpponentGame()
	{
		this.reset();
		GameRNG.reset(GameRNG.randomSeed());
		player_me.reset();
		player_op = new Player(1, I18N.t("game.player2"), dm.constructOpponentDeck(false));
		this.endScreen.classList.add("hide");
		this.startGame();
	}

	// Restarts the last game with the dame decks
	rematchGame(){
		this.reset();
		GameRNG.reset(GameRNG.randomSeed());
		player_me.reset();
		player_op.reset();
		this.endScreen.classList.add("hide");
		this.startGame();
	}
	
	// Executes effects in list. If effect returns true, effect is removed.
	async runEffects(effects){
		for (let i=effects.length-1; i>=0; --i){
			let effect = effects[i];
			if (await effect())
				effects.splice(i,1)
		}
	}
	
}

// Contians information and behavior of a Card
class Card {

	constructor(card_data, player) {
		this.name = card_data.name;
		// name stays the canonical (English) identity used by all game logic;
		// displayName is what the UI shows and may be translated.
		this.displayName = I18N.card(card_data.name);
		this.basePower = this.power = Number(card_data.strength);
		this.faction = card_data.deck;
		this.abilities = (card_data.ability === "") ? [] : card_data.ability.split(" ");
		this.row = (card_data.deck === "weather") ? card_data.deck : card_data.row;
		this.filename = card_data.filename;
		if (card_data.muster)
		{
			this.muster = card_data.muster;
		}
		this.placed = [];
		this.removed = [];
		this.activated = [];
		this.holder = player;
		
		this.hero = false;
		if (this.abilities.length > 0) {
			this.audio = this.abilities[this.abilities.length-1];
			if (this.abilities[0] === "hero") {
				this.hero = true;
				this.abilities.splice(0, 1);
			}
			for (let x of this.abilities) {
				let ab = ability_dict[x];
				if ("placed" in ab) this.placed.push(ab.placed);
				if ("removed" in ab) this.removed.push(ab.removed);
				if ("activated" in ab) this.activated.push(ab.activated);
			}
		}
		
		if (this.row === "leader")
			this.desc_name = I18N.t("game.leaderAbility");
		else if (this.abilities.length > 0) {
			const key = this.abilities[this.abilities.length-1];
			this.desc_name = I18N.ability(key, "name", ability_dict[key].name);
		}
		else if (this.row==="agile")
			this.desc_name = I18N.ability("agile", "name", "agile");
		else if (this.hero)
			this.desc_name = I18N.ability("hero", "name", "hero");
		else
			this.desc_name = "";

		this.desc = this.row ==="agile" ? I18N.ability("agile", "description", ability_dict["agile"].description) : "";
		for (let i=this.abilities.length-1; i>=0; --i) {
			const key = this.abilities[i];
			// internal markers like "vildkarrl" have no description
			this.desc += I18N.ability(key, "description", ability_dict[key].description) || "";
		}
		if (this.hero)
			this.desc += I18N.ability("hero", "description", ability_dict["hero"].description);
		
		this.elem = this.createCardElem(this);
	}
	
	// Returns the identifier for this type of card
	id() {
		return this.name;
	}
	
	// Sets and displays the current power of this card
	setPower(n){
		if (this.name === "Decoy")
			return;
		let elem = this.elem.children[0].children[0];
		if (n !== this.power) {
			this.power = n;
			elem.innerHTML = this.power;
		}
		elem.style.color = (n>this.basePower) ? "goldenrod" : (n<this.basePower) ? "red" : "";
	}
	
	// Resets the power of this card to default
	resetPower(){
		this.setPower(this.basePower);
	}
	
	// Automatically sends and translates this card to its apropriate row from the passed source
	async autoplay(source){
		await board.toRow(this, source);
	}
	
	// Animates an ability effect
	async animate(name, bFade = true, bExpand = true) {
		const session = game.session;
		AudioManager.playSFX(name);
		if (name === "scorch") {
			return await this.scorch(name);
		}
		let anim = this.elem.children[3];
		anim.style.backgroundImage = iconURL("anim_" + name);
		await sleep(50);
		
		if (bFade) fadeIn(anim, 300);
		if (bExpand) anim.style.backgroundSize = "100% auto";
		await sleep(300);
		
		if (bExpand) anim.style.backgroundSize = "80% auto";
		await sleep(1000);
		
		if (bFade) fadeOut(anim, 300);
		if (bExpand) anim.style.backgroundSize = "40% auto";
		await sleep(300);
		
		anim.style.backgroundImage = "";
		// Callers act on the board right after an animation (spy draws, scorch
		// kills): stop them if the game was left meanwhile
		if (session !== game.session)
			return abandon();
	}
	
	// Animates the scorch effect
	async scorch(name){
		let anim = this.elem.children[3];
		anim.style.backgroundSize = "cover";
		anim.style.backgroundImage = iconURL("anim_" + name);
		await sleep(50);
		
		fadeIn(anim, 300);
		await sleep(1300);
		
		fadeOut(anim, 300);
		await sleep(300);
		
		anim.style.backgroundSize = "";
		anim.style.backgroundImage = "";
	}
	
	// Returns true if this is a combat card that is not a Hero
	isUnit(){
		return !this.hero && (this.row === "close" || this.row === "ranged" || this.row === "siege" || this.row === "agile");
	}
	
	// Returns true if card is sent to a Row's special slot
	isSpecial() {
		return this.name === "Commander's Horn" || this.name === "Mardroeme";
	}

	isHero() { return this.hero; }

	// Compares by type then power then name
	static compare(a, b){
		var dif = factionRank(a) - factionRank(b);
		if (dif !== 0)
			return dif;
		dif = a.basePower - b.basePower;
		if (dif && dif !== 0)
			return dif;
		// Not localeCompare: its order depends on the browser's locale, and online
		// play sends hand/row indices, so both clients must sort identically.
		return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
		
		function factionRank(c){ return c.faction === "special" ? -2 : (c.faction === "weather") ? -1 : 0; }
	}

	// Creates an HTML element based on the card's properties
	createCardElem(card){
		let elem = document.createElement("div");
		elem.style.backgroundImage = smallURL(card.faction + "_" + card.filename);
		elem.classList.add("card");
		elem.setAttribute('data-title', card.displayName);
		elem.addEventListener("click", () => ui.selectCard(card), false);
		
		if (card.row === "leader")
			return elem;
		
		let power = document.createElement("div");
		elem.appendChild(power);
		let bg;
		if (card.hero) {
			bg = "power_hero";
			elem.classList.add("hero");
		} else if (card.faction === "weather") {
			bg = "power_" + card.abilities[0];
		} else if (card.faction === "special") {
			bg = "power_" + card.abilities[0];
			elem.classList.add("special");
		} else {
			bg = "power_normal";
		}
		power.style.backgroundImage = iconURL(bg);
		
		let row = document.createElement("div");
		elem.appendChild(row);
		if (card.row === "close" || card.row === "ranged" || card.row === "siege" || card.row === "agile") {
			let num = document.createElement("div");
			num.appendChild( document.createTextNode(card.basePower) );
			num.classList.add("center");
			power.appendChild(num);
			row.style.backgroundImage = iconURL("card_row_" + card.row);
		}

		let abi = document.createElement("div");
		elem.appendChild(abi);
		if (card.faction !== "special" && card.faction !== "weather" && card.abilities.length > 0) {
			let str =  card.abilities[card.abilities.length-1];
			if (str === "cerys")
				str = "muster";
			if (str.startsWith("avenger"))
				str = "avenger";
			if (str === "scorch_c" || str == "scorch_r" || str === "scorch_s")
				str = "scorch";
			abi.style.backgroundImage = iconURL("card_ability_" + str);
		} else if (card.row === "agile")
			abi.style.backgroundImage = iconURL("card_ability_" + "agile");
		
		elem.appendChild( document.createElement("div") ); // animation overlay
		elem.addEventListener('mouseenter', CLICK_EVENT_SFX);
		return elem;
	}

	
	// Takes ID-Count object pairs and expands to a list of corresponding IDs
	static expandIDCounts(card_id_list)
	{
		return card_id_list.reduce((a,c) => a.concat(clone(c.count, card_dict[c.index])), []);
		function clone(n ,elem) { for (var  i=0, a=[]; i<n; ++i) a.push(elem); return a; }
	}

	// Takes ID-Count object pairs and returns a list of corresponding Cards
	static getCardsFromIdCounts(card_id_list, player)
	{
		return Card.expandIDCounts(card_id_list).map(e => new Card(e, player));
	}
}

// Handles notifications and client interration with menus
class UI {
	constructor() {
		this.carousels = [];
		this.notif_elem = document.getElementById("notification-bar");
		document.getElementById('exit-game').addEventListener('click', ()=>game.exitGame(), false);
		this.preview = document.getElementsByClassName("card-preview")[0];		
		[...document.getElementsByClassName("card-description-close")].forEach(btn =>
			btn.addEventListener("click", e => {
				e.stopPropagation();
				btn.closest(".card-description").classList.add("hide");
			}, false));
		this.previewCard = null;
		this.lastRow = null;
		this.toggleSettings = [];
		document.getElementById("pass-button").addEventListener("click", () => {
			if (!player_me.takeAction())
				return;
			mp.send({t: "pass"});
			player_me.passRound();
			AudioManager.playSFX('pass');
		}, false);
		document.getElementById("afk-pass-op").addEventListener("click", () => AfkClock.ask(), false);
		document.getElementById("click-background").addEventListener("click", () => ui.cancel(), false);
		// Music popover (music.js)
		this.toggleSettings.push(document.getElementById("toggle-music"));
		this.toggleNotifications_elem = document.getElementById("toggle-notifications");
		this.toggleSettings.push(this.toggleNotifications_elem);
		this.toggleNotifications_elem.addEventListener("click", () => this.toggleNotifications(), false);
		if (!Settings.notifications.isEnabled())
			this.toggleNotifications_elem.classList.add("fade");
		this.toggleSFX_elem = document.getElementById("toggle-sfx");
		this.toggleSettings.push(this.toggleSFX_elem);
		this.toggleSFX_elem.addEventListener('click', () => this.toggleSFX())
		if (!Settings.soundEffects.isEnabled())
			this.toggleSFX_elem.classList.add("fade");
		// Chat settings popover (chat.js)
		this.toggleSettings.push(document.getElementById("toggle-chat-settings"));

		this.toggleFeedback_elem = document.getElementById("toggle-feedback");
		this.toggleSettings.push(this.toggleFeedback_elem);
		this.feedbackModal = document.getElementById("feedback-modal");
		const closeFeedback = () => this.feedbackModal.classList.add("hide");
		this.toggleFeedback_elem.addEventListener("click", () => this.feedbackModal.classList.remove("hide"));
		this.feedbackModal.querySelector(".fb-close").addEventListener("click", closeFeedback);
		this.feedbackModal.addEventListener("click", e => { if (e.target === this.feedbackModal) closeFeedback(); });
		this.feedbackModal.querySelectorAll(".fb-btn, .fb-repo").forEach(a => a.addEventListener("click", closeFeedback));
		document.addEventListener("keydown", e => { if (e.key === "Escape" && !this.feedbackModal.classList.contains("hide")) closeFeedback(); });

		EventManager.gameOpened.bind(()=>this.toggleSettings.forEach(e=>e.classList.remove('deck-menu')));
		EventManager.customizationOpened.bind(()=>this.toggleSettings.forEach(e=>e.classList.add('deck-menu')));

		[	'.settings-button',
			'#chat-button',
			'.deck-options',
			'#pass-button',
			'#end-screen .end-actions button',
			'#op-preview-leader',
			'#opponent-preview button'
		].forEach(addMouseEnterSFXBySelector);
	}
	
	// Enables or disables client interration
	enablePlayer(enable){
		let main = document.getElementsByTagName("main")[0].classList;
		if (enable) main.remove("noclick"); else main.add("noclick");
		// On the opponent's turn cards can still be looked at (style.css). Not in a
		// replay, whose controls use the same keys as the card viewer.
		main.toggle("can-inspect", !enable && game.currPlayer === player_op && !mp.replay);
	}

	// Whether the board takes no actions, e.g. on the opponent's turn
	isLocked() {
		return document.getElementsByTagName("main")[0].classList.contains("noclick");
	}
	
	toggleNotifications() {
		Settings.notifications.toggle();
		const useNotificaitons = Settings.notifications.isEnabled();
		if (useNotificaitons)
		{
			this.toggleNotifications_elem.classList.remove("fade");
		}
		else
		{
			this.toggleNotifications_elem.classList.add("fade");
		}
	}

	toggleSFX() {
		Settings.soundEffects.toggle();
		const useSFX = Settings.soundEffects.isEnabled();
		if (useSFX)
		{
			this.toggleSFX_elem.classList.remove("fade");
		}
		else
		{
			this.toggleSFX_elem.classList.add("fade");
		}
	}
	
	// Called when the player selects a selectable card
	async selectCard(card) {
		// After the match and on the opponent's turn the hand can only be looked
		// at; a placing preview would highlight rows the card can't be played to
		if (game.state === GameState.END_SCREEN || this.isLocked())
			return this.viewCard(card);
		let row = this.lastRow;
		let pCard = this.previewCard;
		if (card === pCard)
			return;
		if (pCard === null || card.holder.hand.cards.includes(card)) {
			this.setSelectable(null, false);
			this.showPreview(card);
		} else if (pCard.name === "Decoy") {
			if (!player_me.takeAction())
				return;
			mp.send({t: "decoy", i: pCard.holder.hand.cards.indexOf(pCard), d: mp.destToWire(row), j: row.cards.indexOf(card)});
			this.hidePreview(card);
			this.enablePlayer(false);
			board.toHand(card, row);
			await board.moveTo(pCard, row, pCard.holder.hand);
			pCard.holder.endTurn();
		}
	}
	
	// Called when the player selects a selectable CardContainer
	async selectRow(row){
		if (this.isLocked())
			return this.inspect(row.cards);
		EventManager.rowSelected.dispatch(row, player_me);
		if (game.placedEffectsActive)
		{
			return;
		}
		this.lastRow = row;
		if (this.previewCard === null) {
			this.inspect(row.cards);
			return;
		}
		if (this.previewCard.name === "Decoy")
			return;
		if (!player_me.takeAction())
			return;
		let card = this.previewCard;
		let holder = card.holder;
		this.hidePreview();
		this.enablePlayer(false);
		if (card.name === "Scorch"){
			mp.send({t: "scorch", i: holder.hand.cards.indexOf(card)});
			this.hidePreview();
			await ability_dict["scorch"].activated(card);
		} else if (card.name === "Decoy") {
			return;
		} else {
			mp.send({t: "play", i: holder.hand.cards.indexOf(card), d: mp.destToWire(row)});
			await board.moveTo(card, row, card.holder.hand);
		}
		holder.endTurn();
	}
	
	// Called when the client cancels out of a card-preview
	cancel(){
		this.hidePreview();
		EventManager.previewCancelled.dispatch();
	}
	
	// Displays a card preview then enables and highlights potential card destinations
	showPreview(card, allowClose = true) {
		this.showPreviewVisuals(card);
		this.setSelectable(card, true);
		AudioManager.playSFX('open');
		if (allowClose)
		{
			document.getElementById("click-background").classList.remove("noclick");
		}
		else
		{
			document.getElementById('leader-me').classList.add("noclick");
			document.getElementById('pass-button').classList.add("noclick");
			player_me.hand.cards.forEach( c => c.elem.classList.add("noclick") );
		}
	}
	
	// Sets up the graphics and description for a card preview
	showPreviewVisuals(card){
		this.previewCard = card;
		this.preview.classList.remove("hide");
		this.preview.getElementsByClassName("card-lg")[0].style.backgroundImage = largeURL(card.faction+"_"+card.filename);
		let desc_elem = this.preview.getElementsByClassName("card-description")[0];
		this.setDescription(card, desc_elem);
	}
	
	// Hides the card preview then disables and removes highlighting from card destinations
	hidePreview(){
		document.getElementById("click-background").classList.add("noclick");
		player_me.hand.cards.forEach( c => c.elem.classList.remove("noclick") );
		document.getElementById('leader-me').classList.remove("noclick");
		document.getElementById('pass-button').classList.remove("noclick");
		
		this.preview.classList.add("hide");
		this.setSelectable(null, false);
		this.previewCard = null;
		this.lastRow = null;
	}
	
	// Sets up description window for a card
	setDescription(card, desc){
		if (!card)
		{
			desc.children[1].innerHTML = "NULL";
			desc.children[2].innerHTML = "";
			return;
		}
		if (card.hero || card.row === "agile" || card.abilities.length > 0 || card.faction === "faction") {
			desc.classList.remove("hide");
			let str = card.row === "agile" ? "agile" : "";
			if (card.abilities.length)
				str = card.abilities[card.abilities.length-1];
			if (str === "cerys")
				str = "muster";
			if (str.startsWith("avenger"))
				str = "avenger";
			if (str === "scorch_c" || str == "scorch_r" || str === "scorch_s")
				str = "scorch";
			if (card.row === "leader" || card.faction === "faction" || card.abilities.length === 0 && card.row !== "agile")
				desc.children[0].style.backgroundImage = "";
			else
				desc.children[0].style.backgroundImage = iconURL("card_ability_" + str);
			desc.children[1].innerHTML = card.desc_name;
			desc.children[2].innerHTML = card.desc;
		} else {
			desc.classList.add("hide");
		}
	}
	
	// Displayed a timed notification to the client
	async notification(name, duration){
		if (!Settings.notifications.isEnabled())
			return;
		if (!duration)
			duration = 1200;
		const fadeSpeed = 150;
		duration = Math.max(400, duration - 2*fadeSpeed);
		this.notif_elem.children[0].id = "notif-" + name;
		this.notif_elem.children[0].setAttribute("data-text", I18N.t("notif." + name));
		await fadeIn(this.notif_elem, fadeSpeed);
		await sleep(duration);
		await fadeOut(this.notif_elem, fadeSpeed);
	}

	// Shows a notification that stays visible until hideNotification() is called.
	// Used to explain waits with no fixed duration (e.g. the opponent is still
	// redrawing online), so the game does not silently appear stuck. This kind of
	// banner is shown even when notifications are disabled: it is the only signal
	// the player has that the game is waiting on the opponent rather than frozen.
	async showNotification(name){
		this.notif_elem.children[0].id = "notif-" + name;
		this.notif_elem.children[0].setAttribute("data-text", I18N.t("notif." + name));
		await fadeIn(this.notif_elem, 150);
	}

	// Hides a notification shown by showNotification().
	async hideNotification(){
		await fadeOut(this.notif_elem, 150);
	}
	
	// Displays a cancellable Carousel for a single card 
	async viewCard(card, action) {
		if (card === null)
			return;
		if (!action)
			return this.inspect([card]);
		let container = new CardContainer();
		container.cards.push(card);
		await this.viewCardsInContainer(container, action);
	}
	
	// Shows cards without pausing the game, so it also works on the opponent's
	// turn. Works on a copy: later changes on the board don't show.
	inspect(cards) {
		if (Carousel.curr || (mp.replay && this.isLocked()))
			return;
		const container = new CardContainer();
		container.cards = cards.slice();
		new Carousel(container, 1, () => {}, () => true, false, true, undefined, false, true).start();
	}

	// Closes a viewer opened by inspect(), before a real choice or the results
	closeInspection() {
		if (Carousel.curr?.bInspect)
			Carousel.curr.exit();
	}

	// Displays a cancellable Carousel for all cards in a container
	async viewCardsInContainer(container, action) {
		action = action ? action : function() {return this.cancel();};
		await this.queueCarousel(container, 1, action, () => true, false, true);
	}
	
	// Displays a Carousel menu of filtered container items that match the predicate.
	// Suspends gameplay until the Carousel is closed. Automatically picks random card if activated for AI player
	async queueCarousel(container, count, action, predicate, bSort, bQuit, title, bRedraw){
		if (game.currPlayer === player_op) {
			if (player_op.controller instanceof ControllerAI)
				for (let i=0; i<count; ++i){
					let cards = container.cards.reduce((a,c,i) => !predicate || predicate(c) ? a.concat([i]) : a, []);
					if (cards.length === 0)
						break;
					await action(container, cards[GameRNG.ai.int(cards.length)]);
				}
			return;
		}
		// A real choice must not queue behind an open viewer: the game would go on without the pick
		this.closeInspection();
		let carousel = new Carousel(container, count, action, predicate, bSort, bQuit, title, bRedraw);
		if (Carousel.curr === undefined || Carousel.curr === null)
			carousel.start();
		else {
			this.carousels.push(carousel);
			return;
		}
		const session = game.session;
		await sleepUntil( () => (this.carousels.length === 0 && (!Carousel.curr || Carousel.curr.bInspect)) || session !== game.session, 100);
		if (session !== game.session)
			return abandon();
	}
	
	// Starts the next queued Carousel
	quitCarousel(){
		if (this.carousels.length > 0) {
			this.carousels.shift().start();
		}
	}

	// Carousel whose selections are replicated between clients in online games.
	// The chooser is the Player whose decision it is: if that player is the
	// local human, each selection is sent over the wire as it happens; if it is
	// the remote player, picks are consumed from the wire and applied directly
	// without opening a carousel. In single-player this behaves exactly like
	// queueCarousel. The local human's picks are recorded either way, and a
	// replay feeds recorded picks through the remote path.
	async queueSyncedCarousel(chooser, container, count, action, predicate, bSort, bQuit, title, bRedraw){
		if (mp.isRemote(chooser)) {
			for (let picks = 0; ; picks++) {
				const m = await mp.next(mp.roleOf(chooser), "pick", "pickEnd");
				if (!mp.live || m.t === "pickEnd")
					return;
				const card = Number.isInteger(m.i) ? container.cards[m.i] : undefined;
				if (picks >= count || !card || (predicate && !predicate(card))) {
					mp.desync();
					return abandon();
				}
				// A replay may show the choice first; it only waits, the pick is the same
				if (mp.replay)
					await ReplayUI.showPick({ chooser, container, index: m.i, pick: picks + 1, count, predicate, redraw: bRedraw },
						() => action(container, m.i));
				else
					await action(container, m.i);
			}
		}
		if (chooser.controller instanceof ControllerAI)
			return await this.queueCarousel(container, count, action, predicate, bSort, bQuit, title, bRedraw);
		const wrapped = async (c, i) => {
			mp.send({t: "pick", i: i});
			return await action(c, i);
		};
		await this.queueCarousel(container, count, wrapped, predicate, bSort, bQuit, title, bRedraw);
		mp.send({t: "pickEnd"});
	}
	
	// Displays a custom confirmation menu 
	async popup(yesName, yes, noName, no, title, description, alpha = .95, close = null) {
		let p = new Popup(yesName, yes, noName, no, title, description, alpha, close);
		await sleepUntil( () => !Popup.curr) 
	}
	
	// Enables or disables selection and highlighting of rows specific to the card
	setSelectable(card, enable){
		if(!enable) {
			for (let row of board.row){
				row.elem.classList.remove("row-selectable");
				row.elem.classList.remove("noclick");
				row.elem_special.classList.remove("row-selectable");
				row.elem_special.classList.remove("noclick");
				row.elem.classList.add("card-selectable");
				
				for (let card of row.cards) {
					card.elem.classList.add("noclick");
				}
			}
			weather.elem.classList.remove("row-selectable");
			weather.elem.classList.remove("noclick");
			return;
		}
		if (card.faction === "weather") {
			for (let row of board.row){
				row.elem.classList.add("noclick");
				row.elem_special.classList.add("noclick");
			}
			weather.elem.classList.add("row-selectable");
			return;
		}
		
		weather.elem.classList.add("noclick");
		
		if (card.name === "Scorch") {
			for (let r of board.row){
				r.elem.classList.add("row-selectable");
				r.elem_special.classList.add("row-selectable");
			}
			return;
		}
		if (card.isSpecial()){
			for (let i=0; i<6; i++){
				let r = board.row[i];
				if (i < 3 || r.special !== null){
					r.elem.classList.add("noclick");
					r.elem_special.classList.add("noclick");
				} else {
					r.elem_special.classList.add("row-selectable");
				}
			}
			return;
		}
		
		board.row.forEach( r => r.elem_special.classList.add("noclick") );
		
		if (card.name === "Decoy"){
			for (let i=0; i<6; ++i) {
				let r = board.row[i];
				let units = r.cards.filter(c => c.isUnit());
				if (i < 3 || units.length === 0) {
					r.elem.classList.add("noclick");
					r.elem_special.classList.add("noclick");
					r.elem.classList.remove("card-selectable");
				} else {
					r.elem.classList.add("row-selectable");
					units.forEach( c => c.elem.classList.remove("noclick") );
				}
			}
			return;
		}
		
		let currRows = card.row === "agile" ? [board.getRow(card, "close", card.holder), board.getRow(card, "ranged", card.holder)] : [board.getRow(card, card.row, card.holder)];
		for (let i=0; i<6; i++){
			let row = board.row[i];
			if (currRows.includes(row)) {
				row.elem.classList.add("row-selectable");
			} else {
				row.elem.classList.add("noclick");
			}
		}
	}

	// used to handle row selection when resetoring agile units via medics.
	// The chooser is the Player whose decision it is; online, the choice is
	// sent to / received from the other client.
	async waitForRowSelection(card, chooser = player_me)
	{
		if (mp.isRemote(chooser)) {
			const m = await mp.next(mp.roleOf(chooser), "row");
			if (!mp.live)
				return null;
			const row = m.d ? mp.destFromWire(m.d) : null;
			if (m.d && !mp.legalDests(card, chooser).includes(row)) {
				mp.desync();
				return abandon();
			}
			return row;
		}
		this.closeInspection();
		game.placedEffectsActive = true;
		ui.setSelectable(null, false);
		ui.showPreview(card, false);
		ui.enablePlayer(true);
		let selectedRow = null;
		let bRowSelected = false;
		const rowSelect = event => {
			const {row, player} = event.detail;
			bRowSelected = true;
			selectedRow = row;
		};
		EventManager.rowSelected.bind(rowSelect);
		EventManager.previewCancelled.bind(rowSelect);
		const session = game.session;
		await sleepUntil(() => bRowSelected === true || session !== game.session);
		EventManager.rowSelected.unbind(rowSelect);
		EventManager.previewCancelled.unbind(rowSelect);
		if (session !== game.session)
			return abandon();
		ui.hidePreview();
		// the play that triggered this is still resolving: no input until the next turn
		ui.enablePlayer(false);
		game.placedEffectsActive = false;
		mp.send({t: "row", d: selectedRow ? mp.destToWire(selectedRow) : null});
		return selectedRow;
	}
}

// Displays up to 5 cards for the client to cycle through and select to perform an action
// Clicking the middle card performs the action on that card "count" times
// Clicking adejacent cards shifts the menu to focus on that card
class Carousel {
	constructor(container, count, action, predicate, bSort, bExit = false, title, bRedraw = false, bInspect = false) {
		if (count <= 0 || !container || !action || container.cards.length === 0)
			return ;
		this.container = container;
		this.count = count;
		this.action = action ? action : () => this.cancel();
		this.predicate = predicate;
		this.bSort = bSort;
		this.indices = [];
		this.index = 0;
		this.bExit = bExit;
		this.title = title;
		this.cancelled = false;
		this.bRedraw = bRedraw;
		this.totalCount = count;
		this.bInspect = bInspect; // view only, see UI.inspect

		if (!Carousel.elem) {
			Carousel.elem = document.getElementById("carousel");
			Carousel.elem.children[0].addEventListener("click", () => Carousel.curr.cancel(), false);
			Carousel.initScrollInput();
		}
		this.elem = Carousel.elem;
		if (!bInspect)
			document.getElementsByTagName("main")[0].classList.remove("noclick");

		this.elem.children[0].classList.remove("noclick");
		this.previews = this.elem.getElementsByClassName("card-lg");
		this.desc = this.elem.getElementsByClassName("card-description")[0];
		this.title_elem = this.elem.children[2];
		this.leftArrow = this.elem.querySelector(".carousel-arrow-left");
		this.rightArrow = this.elem.querySelector(".carousel-arrow-right");
		this.pips = this.elem.querySelector("#carousel-progress");
		[...this.elem.children[0].children].forEach(e => e.addEventListener("mouseout", evt=>Carousel.curr?.nudge(0)));
		this.elem.children[0].style.setProperty('--carousel-trans-time', "0.25s");
	}
	
	// Initializes the current Carousel
	start(){
		if (!this.elem)
			return;
		this.indices = this.container.cards.reduce((a,c,i)=> (!this.predicate || this.predicate(c)) ? a.concat([i]) : a, []);
		if (this.indices.length <= 0)
			return this.exit();
		if (this.bSort)
			this.indices.sort( (a, b) => Card.compare(this.container.cards[a],this.container.cards[b]) );
		
		this.setupControls();
		this.update();
		Carousel.setCurrent(this);

		if (this.title) {
			this.title_elem.innerHTML = this.title;
			this.title_elem.classList.remove("hide");
		} else {
			this.title_elem.classList.add("hide");
		}
		AudioManager.playSFX('open');
		this.elem.classList.toggle("inspecting", this.bInspect);
		this.elem.classList.remove("hide");
		if (!this.bInspect)
			ui.enablePlayer(true);
	}
	
	// Called by the client to cycle cards displayed by n
	shift(event, n){
		(event || window.event).stopPropagation();
		const next = Math.max(0, Math.min(this.indices.length-1, this.index+n));
		if (next === this.index)
			return;
		this.index = next;
		AudioManager.playSFX('ui_card');
		this.update();
	}

	// called when mousing over/out of one of the carousel cards
	nudge(offset = 0)
	{
		const parentClasslist = this.elem.children[0].classList;
		parentClasslist.remove('left');
		parentClasslist.remove('right');
		const magnitude = (offset === 2) ? -1 * Math.sign(offset) : -0.6 * offset;
		this.elem.children[0].style.setProperty('--magnitude', magnitude);
		if (offset < 0)
		{
			parentClasslist.add('left');
		} else if (offset > 0)
		{
			parentClasslist.add('right')
		}
	}
	
	// Called by client to perform action on the middle card in focus
	async select(event) {
		(event || window.event).stopPropagation();
		if (this.bInspect)
			return this.cancel();
		// Ignore double-clicks / repeated Enter while the previous pick's async
		// action is still running, or after the last pick was made.
		if (this.selecting || this.isLastSelection())
			return;
		this.selecting = true;
		if (this.bRedraw)
			this.discardEffect(this.previews[2]);
		--this.count;
		if (this.isLastSelection())
			this.elem.classList.add("hide");
		if (this.count <= 0)
			ui.enablePlayer(false);
		try {
			await this.action(this.container, this.indices[this.index]);
		} catch (e) {
			// Close rather than leave a hidden carousel that blocks the game
			console.error(e);
			this.selecting = false;
			return this.exit();
		} finally {
			this.selecting = false;
		}
		if (this.isLastSelection() && !this.cancelled)
			return this.exit();
		this.update();
		if (this.bRedraw)
			this.drawInEffect(this.previews[2]);
	}
	
	// Called by client to exit out of the current Carousel if allowed. Enables player interraction.
	cancel(){
		if (this.bExit){
			this.cancelled = true;
			AudioManager.playSFX('discard');
			this.exit();
		}
		if (!this.bInspect)
			ui.enablePlayer(true);
	}
	
	// Returns true if there are no more cards to view or select
	isLastSelection(){
		return this.count <= 0 || this.indices.length === 0;
	}
	
	// Updates the visuals of the current selection of cards
	update(){
		this.indices = this.container.cards.reduce((a,c,i)=> (!this.predicate || this.predicate(c)) ? a.concat([i]) : a, []);
		if (this.indices.length <= 0)
		{
			return this.exit();
		}
		if (this.index >= this.indices.length)
			this.index =  this.indices.length-1;
		for (let i=0; i<this.previews.length; i++) {
			let curr = this.index - 2 + i;
			if (curr >= 0 && curr < this.indices.length) {
				let card = this.container.cards[this.indices[curr]];
				this.previews[i].style.backgroundImage = largeURL(card.faction + "_" + card.filename);
				this.previews[i].classList.remove("hide");
				this.previews[i].classList.remove("noclick");
			} else {
				this.previews[i].style.backgroundImage = "";
				this.previews[i].classList.add("hide");
				this.previews[i].classList.add("noclick");
			}
		}
		ui.setDescription(this.container.cards[this.indices[this.index]], this.desc);
		this.refreshControls();
	}

	setupControls(){
		if (this.bRedraw && this.pips) {
			this.pips.classList.remove("hide");
			this.pips.innerHTML = "";
			for (let i = 0; i < this.totalCount; i++)
				this.pips.appendChild(document.createElement("div"));
		} else if (this.pips) {
			this.pips.classList.add("hide");
		}
		this.refreshControls();
	}

	refreshControls(){
		this.leftArrow?.classList.toggle("disabled", this.index <= 0);
		this.rightArrow?.classList.toggle("disabled", this.index >= this.indices.length - 1);
		if (this.bRedraw && this.pips) {
			const used = this.totalCount - this.count;
			[...this.pips.children].forEach((p, i) => p.classList.toggle("used", i < used));
		}
	}

	discardEffect(previewElem){
		if (!previewElem || !previewElem.style.backgroundImage)
			return;
		const rect = previewElem.getBoundingClientRect();
		const ghost = document.createElement("div");
		ghost.className = "carousel-discard";
		ghost.style.backgroundImage = previewElem.style.backgroundImage;
		ghost.style.left = rect.left + "px";
		ghost.style.top = rect.top + "px";
		ghost.style.width = rect.width + "px";
		ghost.style.height = rect.height + "px";
		const sym = document.createElement("div");
		sym.className = "carousel-discard-symbol";
		ghost.appendChild(sym);
		document.body.appendChild(ghost);
		requestAnimationFrame(() => ghost.classList.add("go"));
		setTimeout(() => ghost.remove(), 750);
	}

	// Briefly scales/fades a preview slot in — used for the freshly drawn (or
	// restored) card so the replacement is obvious.
	drawInEffect(elem){
		if (!elem)
			return;
		elem.classList.remove("carousel-drawn");
		void elem.offsetWidth; // restart the animation
		elem.classList.add("carousel-drawn");
	}

	// Clears and quits the current carousel
	exit() {
		for (let x of this.previews)
			x.style.backgroundImage = "";
		this.elem.classList.add("hide");
		Carousel.clearCurrent();
		ui.quitCarousel();
	}
	
	// Statically sets the current carousel
	static setCurrent(curr) {
		this.curr = curr;
	}
	
	// Statically clears the current carousel
	static clearCurrent() {
		this.curr = null;
	}

	// Attached once to the (reused) carousel element. Adds smooth wheel,
	// touch-swipe and keyboard navigation on top of the existing click-to-shift
	static initScrollInput() {
		const row = Carousel.elem.children[0];
		const offsets = [-2, -1, 0, 1, 2];
		[...row.children].forEach((card, i) => {
			const off = offsets[i];
			card.addEventListener("click", e => off === 0 ? Carousel.curr?.select(e) : Carousel.curr?.shift(e, off));
			card.addEventListener("mouseover", () => Carousel.curr?.nudge(off));
		});
		Carousel.elem.querySelector(".carousel-arrow-left").addEventListener("click", e => Carousel.curr?.shift(e, -1));
		Carousel.elem.querySelector(".carousel-arrow-right").addEventListener("click", e => Carousel.curr?.shift(e, 1));
		let wheelAccum = 0;
		let wheelLocked = false;
		const WHEEL_THRESHOLD = 30;
		row.addEventListener("wheel", e => {
			const c = Carousel.curr;
			if (!c) return;
			e.preventDefault();
			// Honour horizontal trackpad scrolling as well as vertical wheels.
			const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
			wheelAccum += delta;
			if (wheelLocked) return;
			if (Math.abs(wheelAccum) >= WHEEL_THRESHOLD) {
				const dir = Math.sign(wheelAccum);
				wheelAccum = 0;
				wheelLocked = true;
				c.shift(e, dir);
				setTimeout(() => { wheelLocked = false; }, 90);
			}
		}, { passive: false });

		let originX = 0, lastX = 0, swiping = false, moved = false;
		row.addEventListener("touchstart", e => {
			if (!Carousel.curr) return;
			originX = lastX = e.touches[0].clientX;
			swiping = true;
			moved = false;
		}, { passive: true });

		row.addEventListener("touchmove", e => {
			const c = Carousel.curr;
			if (!swiping || !c) return;
			e.preventDefault();
			const x = e.touches[0].clientX;
			const step = window.innerWidth * 0.11; // px of drag per card
			let dx = x - originX;
			while (dx >= step)  { c.shift(e, -1); originX += step; dx -= step; moved = true; }
			while (dx <= -step) { c.shift(e,  1); originX -= step; dx += step; moved = true; }
			if (Math.abs(x - lastX) > 4) moved = true;
			lastX = x;
			const mag = Math.max(-1.5, Math.min(1.5, (dx / step) * 1.5));
			row.style.setProperty('--magnitude', mag);
		}, { passive: false });

		const endTouch = e => {
			if (!swiping) return;
			swiping = false;
			row.style.setProperty('--magnitude', 0);
			if (moved && e.cancelable) e.preventDefault();
		};
		row.addEventListener("touchend", endTouch, { passive: false });
		row.addEventListener("touchcancel", endTouch, { passive: false });

		document.addEventListener("keydown", e => {
			const c = Carousel.curr;
			if (!c || Popup.curr) return;
			// Lowercase single-character keys so q works Caps Lock;
			const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
			switch (k) {
				case "ArrowLeft":  e.preventDefault(); c.shift(e, -1); break;
				case "ArrowRight": e.preventDefault(); c.shift(e,  1); break;
				case "Enter":
				case " ":          e.preventDefault(); c.select(e);    break;
				case "Escape":
				case "q":          e.preventDefault(); c.cancel();     break;
			}
		});
	}
}

// Custom confirmation windows
class Popup {
	// close: when given, a corner X that dismisses the popup and calls it
	constructor(yesName, yes, noName, no, header, description, alpha = .95, close = null){
		this.yes = yes ? yes : ()=>{};
		this.no = no ? no : ()=>{};
		this.close = close;
		
		this.elem = document.getElementById("popup");
		let main = this.elem.children[0];
		if (!Popup.bound) {
			Popup.bound = true;
			main.children[2].children[0].addEventListener("click", () => Popup.curr?.selectYes());
			main.children[2].children[1].addEventListener("click", () => Popup.curr?.selectNo());
			main.children[3].addEventListener("click", () => Popup.curr?.selectClose());
			// Enter/Escape pick the first button (Resume, OK), Escape the X when
			// there is one. Skip the key press that opened the popup (e.g. Escape
			// opening the quit popup).
			document.addEventListener("keydown", e => {
				const p = Popup.curr;
				// e.repeat: holding Escape would close and reopen the quit popup
				if (!p || e.repeat || e.timeStamp <= p.openedAt || (e.key !== "Enter" && e.key !== "Escape"))
					return;
				e.preventDefault();
				e.stopImmediatePropagation();
				if (e.key === "Escape" && p.close)
					p.selectClose();
				else
					p.selectYes();
			});
		}
		this.openedAt = performance.now();
		main.children[0].innerHTML = header ? header : "";
		main.children[1].innerHTML = description ? description : "";
		main.children[2].children[0].innerHTML = (yesName) ? yesName : "Yes";
		// passing noName === null creates a single-button popup
		main.children[2].children[1].classList.toggle("hide", noName === null);
		main.children[2].children[1].innerHTML = (noName) ? noName : "No";
		main.children[3].classList.toggle("hide", !close);

		const bgColor = new RGBA(10, 10, 10, alpha);
		this.elem.style.backgroundColor = bgColor.toString();
		
		this.elem.classList.remove("hide");
		Popup.setCurrent(this);
		ui.enablePlayer(true);
	}
	
	// Sets this as the current popup window
	static setCurrent(curr){ this.curr = curr; }
	
	// Unsets this as the current popup window
	static clearCurrent()  { this.curr = null; }
	
	// Called when client selects the positive aciton
	selectYes() {
		this.clear()
		this.yes();
		return true;
	}
	
	// Called when client selects the negative option
	selectNo() {
		this.clear();
		this.no();
		return false;
	}

	// Called when client dismisses the popup with the X
	selectClose() {
		if (!this.close)
			return;
		this.clear();
		this.close();
	}
	
	// Clears the popup and diables player interraction
	clear() {
		ui.enablePlayer(false);
		this.elem.classList.add("hide");
		Popup.clearCurrent();
	}
	
}

// Screen used to customize, import and export deck contents
class DeckMaker {
	static FILTERS = ["all", "close", "ranged", "siege", "hero", "weather", "special"];

	constructor() {
		this.elem = document.getElementById("deck-customization");
		this.bank_elem = document.getElementById("card-bank");
		this.deck_elem = document.getElementById("card-deck");
		this.leader_elem = document.getElementById("card-leader");
		this.leader_elem.children[1].addEventListener("click", () => this.selectLeader(), false);
		this.leader_elem.children[1].addEventListener('mouseenter', CLICK_EVENT_SFX);
		this.filter = {bank: "all", deck: "all"};
		this.makeFilters("bank");
		this.makeFilters("deck");
		const lastFaction = Settings.lastFaction.get();
		this.loadFactionDeck(this.isValidFaction(lastFaction) ? lastFaction : "realms", true);

		this.opponentData = Settings.opponentDeckCustom.get();
		this.updatedCustomOpponent();
		document.getElementById('op-preview-clear').addEventListener('click', () => this.clearOpponentDeck());
		document.getElementById('op-preview-open').addEventListener('click', ()=>this.viewOponentCards());
		document.getElementById("add-opponent").addEventListener("change", () => this.uploadOpponentDeck(), false);


		this.change_elem = document.getElementById("change-faction");
		this.change_elem.addEventListener("click", () => this.selectFaction(), false);
		
		document.getElementById("download-deck").addEventListener("click", () => this.downloadDeck(), false);
		document.getElementById("add-file").addEventListener("change", () => this.uploadPlayerDeck(), false);
		document.getElementById("start-game").addEventListener("click", () => this.startNewGame(), false);
		document.getElementById("start-game").addEventListener("mouseenter", CLICK_EVENT_SFX, false);

		// Decks saved in another tab (no key: storage cleared), or this tab saves its stale copy back over them
		window.addEventListener("storage", e => this.reloadSavedDecks(s => e.key === null || e.key === s.key));
		// Pages restored from the back/forward cache missed those; blocked storage reads as empty
		window.addEventListener("pageshow", e => {
			if (e.persisted)
				this.reloadSavedDecks(s => safeStorage.get(s.key) !== null);
		});
	}

	// Reloads the saved decks which() picks and redraws the one on show
	reloadSavedDecks(which)
	{
		const decks = [...Object.keys(factions).map(f => Settings.getFactionSettings(f)), Settings.opponentDeckCustom];
		const changed = decks.filter(s => which(s) && s.reload());
		if (changed.includes(Settings.getFactionSettings(this.faction)))
			this.loadFactionDeck(this.faction);
		if (changed.includes(Settings.opponentDeckCustom)) {
			this.opponentData = Settings.opponentDeckCustom.get();
			this.updatedCustomOpponent();
		}
	}

	loadFactionDeck(faction, force = false)
	{
		if (!this.isValidFaction(faction))
			return;
		if (!this.setFaction(faction, true))
			return;
		const faction_deck = Settings.getFactionSettings(this.faction).get();
		this.setLeader(faction_deck.leader);
		this.makeBank(this.faction, faction_deck.cards);
		this.update();
	}

	isValidFaction(factionName)
	{
		switch(factionName) 
		{
		case "realms": case "nilfgaard": case "monsters": case "scoiatael": case "skellige":
			return true;
		default:
			return false;
		}
	}
	
	// Called when client selects a deck faction. Clears previous cards and makes valid cards available.
	setFaction(faction_name, force){
		if (!faction_name)
			return;
		if (!force && this.faction === faction_name)
			return false;
		this.elem.getElementsByTagName("h1")[0].innerHTML = I18N.faction(faction_name, "name", factions[faction_name].name);
		this.elem.getElementsByTagName("h1")[0].style.backgroundImage = iconURL("deck_shield_" + faction_name);
		document.getElementById("faction-description").innerHTML = I18N.faction(faction_name, "description", factions[faction_name].description);
		
		this.leaders = 
			card_dict.map((c,i) => ({index: i, card:c}) )
			.filter(c => c.card.deck === faction_name && c.card.row === "leader");
		if (!this.leader || this.faction !== faction_name) {
			this.leader = this.leaders[0];
			this.leader_elem.children[1].style.backgroundImage = largeURL(this.leader.card.deck + "_" + this.leader.card.filename);
		}
		this.faction = faction_name;
		Settings.lastFaction.set(faction_name);
		return true;
	}
	
	// Sets current leader and updates UI
	setLeader(index){
		this.leader = this.leaders.filter( l => l.index == index)[0];
		this.leader_elem.children[1].style.backgroundImage = largeURL(this.leader.card.deck + "_" + this.leader.card.filename);
	}
	
	// Builds the filter tabs above the collection (side "bank") or the deck (side "deck"),
	// in the order of The Witcher 3's deck builder.
	makeFilters(side) {
		const bar = document.getElementById("card-" + side + "-filters");
		for (const filter of DeckMaker.FILTERS) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.dataset.filter = filter;
			btn.setAttribute("data-title", I18N.t(DeckMaker.filterKey(filter)));
			btn.innerHTML = '<svg><use href="#filter-icon-' + filter + '"/></svg>';
			btn.addEventListener("click", () => this.setFilter(side, filter), false);
			btn.addEventListener("mouseenter", CLICK_EVENT_SFX, false);
			bar.appendChild(btn);
		}
	}

	static filterKey(filter) {
		return "deck.filter" + filter[0].toUpperCase() + filter.slice(1);
	}

	// Agile units show under both of their rows, heroes under their row and under "hero".
	static matchesFilter(card_data, filter) {
		switch (filter) {
			case "close":
			case "ranged":
				return card_data.row === filter || card_data.row === "agile";
			case "siege":
				return card_data.row === filter;
			case "hero":
				return card_data.ability.split(" ").includes("hero");
			case "weather":
			case "special":
				return card_data.deck === filter;
			default:
				return true;
		}
	}

	setFilter(side, filter) {
		this.filter[side] = filter;
		(side === "bank" ? this.bank_elem : this.deck_elem).scrollTop = 0;
		this.update();
	}

	// Marks the active tab, names it under the panel title and hides the cards it leaves out
	updateFilters() {
		for (const side of ["bank", "deck"]) {
			const filter = this.filter[side];
			for (const btn of document.getElementById("card-" + side + "-filters").children) {
				btn.classList.toggle("active", btn.dataset.filter === filter);
				btn.setAttribute("aria-pressed", btn.dataset.filter === filter);
			}
			const name = document.getElementById("card-" + side + "-filter-name");
			name.setAttribute("data-i18n", DeckMaker.filterKey(filter));
			name.textContent = I18N.t(DeckMaker.filterKey(filter));
			for (const x of this[side])
				x.elem.classList.toggle("filtered-out", !DeckMaker.matchesFilter(card_dict[x.index], filter));
		}
	}

	// Constructs a bank of cards that can be used by the faction's deck.
	// If a deck is provided, will not add cards to bank that are already in the deck.
	makeBank(faction, deck) {
		this.clear();
		this.filter = {bank: "all", deck: "all"};
		this.bank_elem.scrollTop = 0;
		this.deck_elem.scrollTop = 0;
		let cards = card_dict.map((c,i) => ({card:c, index:i})).filter(
		p => [faction, "neutral", "weather", "special"].includes(p.card.deck) && p.card.row !== "leader");
		
		cards.sort( function(id1, id2) {
			let a = card_dict[id1.index], b = card_dict[id2.index];
			let c1 = {name: a.name, basePower: -a.strength, faction: a.deck};
			let c2 = {name: b.name, basePower: -b.strength, faction: b.deck};
			return Card.compare(c1, c2);
		});
		
		
		let deckMap = {};
		if (deck){
			for (let i of Object.keys(deck)) deckMap[deck[i].index] = deck[i].count;
		}
		cards.forEach( p => {
			let count = deckMap[p.index] !== undefined ? Number(deckMap[p.index]) : 0;
			this.makePreview(p.index, Number.parseInt(p.card.count) - count, this.bank_elem, this.bank,);
			this.makePreview(p.index, count, this.deck_elem, this.deck);
		});
	}
	
	// Creates HTML elements for the card previews
	makePreview(index, num, container_elem, cards){
		let card_data = card_dict[index];
		
		let elem = document.createElement("div");
		elem.style.backgroundImage = largeURL(card_data.deck + "_" + card_data.filename);
		elem.classList.add("card-lg");
		let count = document.createElement("div");
		elem.appendChild(count);
		container_elem.appendChild(elem);
		
		let bankID = {index: index, count: num, elem: elem};
		let isBank = cards === this.bank;
		count.innerHTML = bankID.count;
		cards.push(bankID);
		let cardIndex = cards.length-1;
		elem.addEventListener("click", () => this.select(cardIndex, isBank), false);
		elem.addEventListener("mouseenter", CLICK_EVENT_SFX, false);
		return bankID;
	}
	
	// Updates the card preview elements when any changes are made to the deck
	update(){
		for (let x of this.bank) {
			if (x.count)
				x.elem.classList.remove("hide");
			else
				x.elem.classList.add("hide");
		}
		let total = 0, units = 0, special = 0, strength = 0, hero = 0;
		for (let x of this.deck) {
			let card_data = card_dict[x.index];
			if (x.count)
				x.elem.classList.remove("hide");
			else
				x.elem.classList.add("hide");
			total += x.count;
			if (card_data.deck === "special" || card_data.deck === "weather") {
				special += x.count;
				continue;
			}
			units += x.count;
			strength += card_data.strength * x.count;
			if (card_data.ability.split(" ").includes("hero"))
				hero += x.count;
		}
		this.stats = {total: total, units: units, special: special, strength: strength, hero: hero};
		this.updateFilters();
		this.updateFauxCard(this.bank_elem);
		this.updateFauxCard(this.deck_elem);
		this.updateStats();
	}

	// updates an empty card element to ensure correct alignment when count%3 == 2
	updateFauxCard(container)
	{
		let fauxCard = container.getElementsByClassName('empty')[0];
		if (!fauxCard)
		{
			fauxCard = document.createElement('div');
			fauxCard.classList.add('card-lg');
			fauxCard.classList.add('empty');
		}
		else
		{
			container.removeChild(fauxCard);
		}
		if (container.querySelectorAll(".card-lg:not(.hide):not(.filtered-out)").length % 3 === 2)
		{
			container.appendChild(fauxCard);
		}
	}
	
	// Updates and displays the statistics describing the cards currently in the deck
	updateStats(){
		let stats = document.getElementById("deck-stats");
		stats.children[1].innerHTML = this.stats.total;
		stats.children[3].innerHTML = this.stats.units +(this.stats.units < 22 ? "/22" : "");
		stats.children[5].innerHTML = this.stats.special + "/10";
		stats.children[7].innerHTML = this.stats.strength;
		stats.children[9].innerHTML = this.stats.hero;
		
		stats.children[3].style.color = this.stats.units < 22 ? "red" : "";
		stats.children[5].style.color = (this.stats.special > 10) ? "red" : "";
	}
	
	// Opens a Carousel to allow the client to select a leader for their deck
	selectLeader(){
		let container = new CardContainer();
		container.cards = this.leaders.map(c => {
			let card = new Card(c.card, player_me);
			card.data = c;
			return card;
		});
		
		let index = this.leaders.indexOf(this.leader);
		ui.queueCarousel(container, 1, (c,i) => {
			let data = c.cards[i].data;
			this.leader = data;
			this.leader_elem.children[1].style.backgroundImage = largeURL(data.card.deck + "_" + data.card.filename);
			Settings.getFactionSettings(this.leader.card.deck).setLeader(this.leader);
			AudioManager.playSFX('ui_card_bank');
		}, () => true, false, true);
		Carousel.curr.index = index;
		Carousel.curr.update();
	}
	
	// Opens a Carousel to allow the client to select a faction for their deck
	selectFaction() {
		let container = new CardContainer();
		container.cards = Object.keys(factions).map( f => {
			return {abilities: [f], filename: f, desc_name: I18N.faction(f, "name", factions[f].name), desc: I18N.faction(f, "description", factions[f].description), faction: "faction"};
		});
		let index = container.cards.reduce((a,c,i) => c.filename === this.faction ? i : a, 0);
		ui.queueCarousel(container, 1, (c,i) => {
			this.loadFactionDeck(c.cards[i].filename);
		}, () => true, false, true);
		Carousel.curr.index = index;
		Carousel.curr.update();
	}
	
	// Called when client selects s a preview card. Moves it from bank to deck or vice-versa then updates;
	select(index, isBank){
		if (isBank)
		{
			this.add(index, this.deck);
			this.remove(index, this.bank);
			AudioManager.playSFX('ui_card_bank');
		}
		else
		{
			this.add(index, this.bank);
			this.remove(index, this.deck);
			AudioManager.playSFX('discard');
		}
		Settings.getFactionSettings(this.faction).setCards(this.deck.filter(x => x.count > 0));
		this.update();
	}
	
	// Adds a card to container (Bank or deck)
	add(index, cards) {
		let id = cards[index];
		id.elem.children[0].innerHTML = ++id.count;
	}
	
	// Removes a card from container (bank or deck)
	remove(index, cards) {
		let id = cards[index];
		id.elem.children[0].innerHTML = --id.count;
	}
	
	// Removes all elements in the bank and deck
	clear(){
		while (this.bank_elem.firstChild)
			this.bank_elem.removeChild(this.bank_elem.firstChild);
		while (this.deck_elem.firstChild)
			this.deck_elem.removeChild(this.deck_elem.firstChild);
		this.bank = [];
		this.deck = [];
		this.stats = {};
	}
	
	// Verifies current deck, creates the players and their decks, then starts a new game
	startNewGame(){
		let warning = "";
		if (this.stats.units < 22)
			warning += I18N.t("deck.warnMinUnits");
		if (this.stats.special > 10)
			warning += I18N.t("deck.warnMaxSpecial");
		if (warning != "")
		{
			AudioManager.playSFX("warning");
			return alert(warning);
		}

		// Online, this button is the ready-up toggle; the match itself starts
		// from the lobby once both players are ready
		if (typeof lobby !== "undefined" && lobby.inMultiplayer)
			return lobby.toggleReady();

		GameRNG.reset(GameRNG.randomSeed());

		const me_deck = {
			faction: this.faction,
			leader: card_dict[this.leader.index],
			cards: this.deck.filter(x => x.count > 0)
		};
		const op_deck = this.constructOpponentDeck(true);

		player_me = new Player(0, I18N.t("game.player1"), me_deck);
		player_op = new Player(1, I18N.t("game.player2"), op_deck);

		this.elem.classList.add("hide");
		game.startGame();
	}

	constructOpponentDeck(useCustom = true)
	{
		let op_deck;
		if (!useCustom || isEmpty(dm.opponentData))
		{
			op_deck = JSON.parse( premade_deck[randomInt(Object.keys(premade_deck).length)] );
			op_deck.cards = op_deck.cards.map(c => ({index:c[0], count:c[1]}) );
			// Leaders that play a card from the deck only come with decks holding it
			const names = op_deck.cards.map(c => card_dict[c.index].name);
			const leaders = card_dict.filter(c => c.row === "leader" && c.deck === op_deck.faction && (!ability_dict[c.ability].needs || names.includes(ability_dict[c.ability].needs)));
			op_deck.leader = leaders[randomInt(leaders.length)];
		}
		else
		{
			op_deck = {};
			op_deck.cards = dm.opponentData.cards;
			op_deck.leader = card_dict[dm.opponentData.leader];
			op_deck.faction = op_deck.leader.deck;
		}
		return op_deck;
	}
	
	// Converts the current deck to a JSON string
	deckToJSON(){
		let obj = {
			faction: this.faction,
			leader: this.leader.index, 
			cards: this.deck.filter(x => x.count > 0).map(x => [x.index, x.count] )
		};
		return JSON.stringify(obj);
	}
	
	// Called by the client to downlaod the current deck as a JSON file
	downloadDeck(){
		let json = this.deckToJSON();
		let str = "data:text/json;charset=utf-8," + encodeURIComponent(json);
		let hidden_elem = document.getElementById('download-json');
		hidden_elem.href = str;
		hidden_elem.download = "GwentDeck.json";
		hidden_elem.click();
	}

	uploadDeck(id, callback)
	{
		let files = document.getElementById(id).files;
		if (files.length <= 0)
			return false;
		let fr = new FileReader();
		fr.onload = e => {
			try {
				const deck = this.deckFromJSON(e.target.result);
				// undefined: not parsable (already reported); anything else,
				// even null or 0, goes to validation which explains what's wrong
				if (deck !== undefined)
					callback(deck);
				
			} catch (e) {
				alert(I18N.t("deck.uploadBadFormat"));
			}
			finally
			{
				document.getElementById(id).value = "";
			}
		}
		fr.readAsText(files.item(0));
	}
	
	// Called by the client to upload a JSON file representing a new deck
	uploadPlayerDeck() {
		this.uploadDeck("add-file", deck => this.loadPlayerDeck(deck, false));
	}

	uploadOpponentDeck()
	{
		this.uploadDeck('add-opponent', deck => this.loadOpponentDeck(deck, false));
	}
	
	// Creates a deck from a JSON file's contents and sets that as the current deck
	// Notifies client with warnings if the deck is invalid
	deckFromJSON(json) {
		let deck;
		try {
			deck = JSON.parse(json);
			return deck;
		} catch (e) {
			AudioManager.playSFX('warning');
			alert(I18N.t("deck.uploadNotParsable"));
			return;
		}
	}

	// Validates a raw {faction, leader, cards:[[index,count]]} deck. Problems that
	// can be fixed up (unknown or off-faction cards, too many copies) are listed
	// and the user may import anyway; a bad faction or leader rejects the deck.
	// enforceSize also requires a playable deck (22+ units, at most 10 specials),
	// for decks that go straight into a match: the custom opponent and the
	// online opponent's deck.
	loadDeck(deck, silent = true, enforceSize = false)
	{
		const reject = message => {
			if (!silent) {
				AudioManager.playSFX('warning');
				alert(message);
			}
			return null;
		};
		if (!deck || typeof deck !== "object" || !Array.isArray(deck.cards) || deck.cards.length > 100)
			return reject(I18N.t("deck.uploadBadFormat"));
		const leaderIndex = Number(deck.leader);
		const leader = Number.isInteger(leaderIndex) ? card_dict[leaderIndex] : undefined;
		if (!this.isValidFaction(deck.faction) || !leader || leader.row !== "leader")
			return reject(I18N.t("deck.uploadBadFormat"));
		const factionName = I18N.faction(deck.faction, "name", factions[deck.faction].name);
		if (leader.deck !== deck.faction)
			return reject(I18N.t("deck.warnLeaderFaction", {leader: I18N.card(leader.name), faction: factionName}));

		let warning = "";
		const seen = new Set();
		const cards = [];
		for (const c of deck.cards) {
			if (!Array.isArray(c))
				continue;
			// ids and counts may arrive as strings; normalise so "8" and 8 dedupe
			const index = Number(c[0]), count = Number(c[1]);
			const card = Number.isInteger(index) ? card_dict[index] : undefined;
			if (!card || card.row === "leader") {
				warning += I18N.t("deck.warnUnknownCard", {id: c[0]});
				continue;
			}
			if (seen.has(index) || count === 0)
				continue;
			seen.add(index);
			if (!Number.isInteger(count) || count < 0) {
				warning += I18N.t("deck.warnInvalidCount", {card: I18N.card(card.name), count: c[1]});
				continue;
			}
			if (![deck.faction, "neutral", "special", "weather"].includes(card.deck)) {
				warning += I18N.t("deck.warnWrongFaction", {card: I18N.card(card.name), faction: factionName});
				continue;
			}
			const max = Number(card.count);
			if (count > max)
				warning += I18N.t("deck.warnCardCount", {have: count, max: max, card: I18N.card(card.name)});
			cards.push({index: index, count: Math.min(count, max)});
		}
		if (enforceSize) {
			const special = cards.filter(c => ["special", "weather"].includes(card_dict[c.index].deck)).reduce((a, c) => a + c.count, 0);
			const units = cards.reduce((a, c) => a + c.count, 0) - special;
			if (units < 22 || special > 10)
				return reject((units < 22 ? I18N.t("deck.warnMinUnits") : "") + (special > 10 ? I18N.t("deck.warnMaxSpecial") : ""));
		}
		// prompt warning if necessary
		if (warning)
		{
			if (silent)
			{
				return null;
			}
			AudioManager.playSFX('warning');
			if (!confirm(warning + "\n" + I18N.t("deck.confirmImport")))
			{
				return null;
			}
		}
		return {faction: deck.faction, leader: leaderIndex, cards: cards};
	}

	loadPlayerDeck(deck, silent = true)
	{
		const loadedDeck = this.loadDeck(deck, silent);
		if (!loadedDeck)
			return;
		
		// Use deck to update current player faction and cards in deck maker
		this.setFaction(loadedDeck.faction, true);
		this.setLeader(loadedDeck.leader);
		this.makeBank(loadedDeck.faction, loadedDeck.cards);
		Settings.getFactionSettings(loadedDeck.faction).set(loadedDeck);
		this.update();
	}

	loadOpponentDeck(deck, silent = true)
	{
		const loadedDeck = this.loadDeck(deck, silent, true);
		if (!loadedDeck)
			return;
		this.opponentData = loadedDeck;
		Settings.opponentDeckCustom.set(loadedDeck);
		this.updatedCustomOpponent();
	}

	async clearOpponentDeck()
	{
		Settings.opponentDeckCustom.clear();
		this.opponentData = Settings.opponentDeckCustom.get();
		this.updatedCustomOpponent();
	}

	updatedCustomOpponent()
	{
		const factionElem = document.getElementById('op-preview-faction');
		const leaderElem = document.getElementById('op-preview-leader');
		const buttons = ['op-preview-clear', 'op-preview-open'].map(id=>document.getElementById(id));
		// The label carries data-i18n="deck.random" for the static markup; drop it
		// while a leader is shown, or the page-load translation pass resets it
		if (isEmpty(this.opponentData))
		{
			leaderElem.children[1].setAttribute("data-i18n", "deck.random");
			leaderElem.children[1].innerHTML = I18N.t("deck.random");
			[factionElem, ...buttons].forEach(e=>e.classList.add('hide'));
		}
		else
		{
			factionElem.style.setProperty('background-image', iconURL('deck_shield_' + this.opponentData.faction));
			leaderElem.children[1].removeAttribute("data-i18n");
			leaderElem.children[1].innerHTML = I18N.card(card_dict[this.opponentData.leader].name);
			[factionElem, ...buttons].forEach(e=>e.classList.remove('hide'));
		}
	}

	viewOponentCards()
	{
		if (isEmpty(this.opponentData))
			return;
		// const leader = card_dict[this.opponentData.leader];
		const leader = {index: this.opponentData.leader, count:1};
		const container = new CardContainer();
		//container.cards = [leader, ...Card.this.opponentData.cards];
		container.cards = Card.getCardsFromIdCounts([leader, ...this.opponentData.cards]);
		ui.queueCarousel(container, 1, ()=>{}, ()=>true, false, true, I18N.t("deck.opponentDeckTitle"));
	}
}

class AudioManager
{
	static source = {};

	static init()
	{
		[
			'turn_me', 'turn_op', "ui_card", 'ui_card_bank', 'open', 'draw',
			'clear', 'fog', 'frost', 'rain', 
			'horn', 'spy', 'medic', 'morale', 'scorch', 'bond', 'decoy', "mardroeme",
			'hero', 'common_close', 'common_ranged', 'common_siege'
		].forEach(s => AudioManager.source[s] = getAudio(s));
	}

	static async play(key, waitTime = -1, forceWait = false)
	{
		if (AudioManager.source[key])
		{
			const audio = AudioManager.source[key];
			if (!audio)
				return;
			if (audio instanceof Audio)
			{
				const isPlaying = audio.currentTime > 0 && !audio.paused && !audio.ended 
				if (isPlaying)
				{
					audio.pause();
					audio.currentTime = 0;
				}
				if (waitTime === -1 || (!forceWait && waitTime >= audio.duration * 1000))
					return await asyncAudio(audio);
				else
				{
					audio.play();
					return await sleep(waitTime);
				}
			}
		}
		else
		{
			return await playAudio(key)
		}
	}

	static async playSFX(key, waitTime = -1, forceWait = false)
	{
		// A replay skipping ahead plays every move at once: keep it silent
		const skipping = typeof Replay !== "undefined" && mp.replay && Replay.seeking();
		if (Settings.soundEffects.isEnabled() && !skipping)
		{
			return await AudioManager.play(key, waitTime, forceWait);
		}
	}
}

class AudioCycle
{
	constructor(...paths)
	{
		this.sources = [];
		this.index = 0;
		for (let i = 0; i < paths.length; ++i)
		{
			this.sources.push(audioURL(paths[i]));
		}
	}

	play()
	{
		this.sources[this.index].play().then(a => {
			a.pause();
			a.currentTime = 0;
		});
		this.index = (this.index + 1) % this.sources.length;
	}

	pause()
	{
		this.sources.forEach(a => a.pause());
	}
}

class ToggleOption
{
	constructor(key, enableByDefault = true, action = ()=>{})
	{
		this.key = key;
		const saved = safeStorage.get(this.key);
		this.enabled = (saved !== null && saved !== undefined) ? saved==="true" : enableByDefault;
		this.action = action;
	}
	isEnabled() { return this.enabled; }
	setEnabled(enable)
	{
		if (this.enabled === enable)
		{
			return;
		}
		this.enabled = enable;
		safeStorage.set(this.key, this.enabled);
		this.action(this.enabled);
	}
	enable() { this.setEnabled(true); }
	disable() { this.setEnabled(false); }
	toggle() { this.setEnabled(!this.enabled); }
}

class SavedObject
{
	constructor(key, defaultValue = {}, action = ()=>{}, isValid = () => true)
	{
		this.key = key;
		if (typeof defaultValue === "string" || defaultValue instanceof String)
			defaultValue = JSON.parse(defaultValue);
		this.defaultValue = defaultValue;
		this.isValid = isValid;
		this.obj = this.load();
		this.action = action;
	}
	// Corrupt or invalid saved data falls back to the default instead of
	// breaking the app on every load.
	load()
	{
		const raw = safeStorage.get(this.key);
		let saved = null;
		if (raw !== null) {
			try { saved = JSON.parse(raw); } catch (e) {}
			if (saved === null || !this.isValid(saved)) {
				saved = null;
				safeStorage.remove(this.key);
			}
		}
		return saved !== null ? saved : structuredClone(this.defaultValue); // edits to obj must not reach the default
	}
	// Re-reads the saved value; returns whether it changed
	reload()
	{
		const before = JSON.stringify(this.obj);
		this.obj = this.load();
		return JSON.stringify(this.obj) !== before;
	}
	get()
	{
		return this.obj;
	}
	set(newObj)
	{
		if (!this.key)
		{
			return;
		}
		if (newObj === null || newObj === undefined)
		{
			newObj = {};
		}
		this.obj = newObj;
		safeStorage.set(this.key, JSON.stringify(newObj));
		if (this.action)
			this.action(this.obj);
	}
	clear()
	{
		this.obj = {};
		safeStorage.remove(this.key);
	}
}

class SavedDeck extends SavedObject
{
	// faction: the faction this deck must belong to, or null for a deck of any
	// faction that may also be empty (the custom opponent deck).
	constructor(key, defaultValue = {}, faction = null)
	{
		super(key, defaultValue, ()=>{}, deck => SavedDeck.isValid(deck, faction));
	}

	static isValid(deck, faction)
	{
		if (!deck || typeof deck !== "object" || Array.isArray(deck))
			return false;
		if (!faction && isEmpty(deck))
			return true;
		if (!DeckMaker.prototype.isValidFaction(deck.faction) || (faction && deck.faction !== faction))
			return false;
		const leader = card_dict[deck.leader];
		if (!leader || leader.row !== "leader" || leader.deck !== deck.faction)
			return false;
		const cardsValid = Array.isArray(deck.cards) && deck.cards.every(c => {
			const card = Array.isArray(c) && card_dict[c[0]];
			return card && card.row !== "leader" && [deck.faction, "neutral", "weather", "special"].includes(card.deck) &&
				Number.isInteger(Number(c[1])) && c[1] >= 0 && c[1] <= Number(card.count);
		});
		if (!cardsValid)
			return false;
		// The custom opponent goes straight into a match, so it must be playable
		// (a player's own deck may be saved unfinished; Start game checks it)
		if (!faction) {
			const special = deck.cards.filter(c => ["special", "weather"].includes(card_dict[c[0]].deck)).reduce((a, c) => a + Number(c[1]), 0);
			const units = deck.cards.reduce((a, c) => a + Number(c[1]), 0) - special;
			return units >= 22 && special <= 10;
		}
		return true;
	}
	get()
	{
		const temp_deck = {...super.get()};
		if (temp_deck.cards)
		{
			temp_deck.cards = temp_deck.cards.map(c => ({index: c[0], count: c[1]}) );
		}
		return temp_deck;
	}
	set(newObj)
	{
		const temp_deck = {...newObj};
		temp_deck.cards = newObj.cards.map(c => [c.index, c.count]);
		super.set(temp_deck);
	}
	setCards(cards)
	{
		const deck = super.get();
		deck.cards = cards.map(c => [c.index, c.count]);
		super.set(deck);
	}
	setLeader(leader)
	{
		const deck = super.get();
		deck.leader = leader.index;
		super.set(deck);
	}
}

class SavedString
{
	constructor(key, defaultValue = "", action = ()=>{})
	{
		this.key = key;
		let saved = safeStorage.get(this.key);
		if (saved === null || saved === undefined)
			saved = defaultValue;
		this.value = saved;
		this.action = action;
	}
	get() { return this.value; }
	set(newValue)
	{
		if (this.value === newValue)
			return;
		this.value = newValue;
		safeStorage.set(this.key, newValue);
		if (this.action)
			this.action(this.value);
	}
}

class Settings
{
	static music = new ToggleOption("gc-music", false);
	static notifications = new ToggleOption("gc-notifications", true);
	static soundEffects = new ToggleOption("gc-sound-effects", false);
	static matchAlert = new ToggleOption("gc-match-alert", true); // ignores the sound effects toggle
	static matchAlertVolume = new SavedString("gc-match-alert-volume", "80"); // 0-100
	static matchNotify = new ToggleOption("gc-match-notify", false);
	static quickChat = new ToggleOption("gc-quick-chat", true);
	static textChat = new ToggleOption("gc-text-chat", true);
	static playerName = new SavedString("gc-player-name", ""); // sent to online opponents, blank for none
	static playerPic = new SavedString("gc-player-pic", ""); // a PlayerPic id, blank for none
	static showOpponentName = new ToggleOption("gc-show-opponent-name", true); // and their portrait
	static lastFaction = new SavedString("gc-last-faction", "realms"); 
	static realmsDeck = new SavedDeck("gc-deck-realms", premade_deck[0], "realms");
	static nilfgaardDeck = new SavedDeck("gc-deck-nilfgaard", premade_deck[2], "nilfgaard");
	static monstersDeck = new SavedDeck("gc-deck-monsters", premade_deck[4], "monsters");
	static scoiataelDeck = new SavedDeck("gc-deck-scoiatael", premade_deck[6], "scoiatael");
	static skelligesDeck = new SavedDeck("gc-deck-skellige", premade_deck[8], "skellige");
	static opponentDeckCustom = new SavedDeck("gc-deck-opponent-custom");
	
	static getFactionSettings(factionName)
	{
		switch(factionName) {
			case "realms":
				return Settings.realmsDeck;
			case "nilfgaard":
				return Settings.nilfgaardDeck;
			case "monsters":
				return Settings.monstersDeck;
			case "scoiatael":
				return Settings.scoiataelDeck;
			case "skellige":
				return Settings.skelligesDeck;
		}
		return null;
	}
}

class GameEvent
{
	constructor(id, signature)
	{
		this.id = id;
		this.signature = signature;
		if (!signature)
		{
			throw "Must pass in a signature as an array of param names";
		}
	}
	bind(listenter)
	{
		window.addEventListener(this.id, listenter);
	}
	unbind(listenter)
	{
		window.removeEventListener(this.id, listenter);
	}
	dispatch(...params)
	{
		const detail = {};
		for (let i = 0; i < params.length && i < this.signature.length; i++)
		{
			detail[this.signature[i]] = params[i];
		}
		window.dispatchEvent(new CustomEvent(this.id, {detail: detail}));
	}
}

class EventManager 
{
	static rowSelected;
	static previewCancelled;

	constructor()
	{
		EventManager.rowSelected = new GameEvent("row-selected", ['row', 'player'])
		EventManager.previewCancelled = new GameEvent("preview-cancelled", []);
		EventManager.gameOpened = new GameEvent("game-opened", []);
		EventManager.customizationOpened = new GameEvent('customize-opened', []);
		EventManager.roundPassed = new GameEvent('round-passed', ['player', 'round']);
		EventManager.roundStarted = new GameEvent('round-started', ['round', 'starting-player']);
		EventManager.roundEnded = new GameEvent('round-started', ['round', 'points-me', 'points-op']);
		EventManager.gameStateChanged = new GameEvent('game-state-changed', ['oldState', 'newState']);
	}
}

// Translates a card between two containers
async function translateTo(card, container_source, container_dest){
	if (!container_dest || !container_source)
		return;
	if (container_dest === player_op.hand && container_source === player_op.deck)
		return;
	
	let elem = card.elem;
	let source = !container_source ? card.elem : getSourceElem(card, container_source, container_dest);
	let dest = getDestinationElem(card, container_source, container_dest);
	if (!isInDocument(elem))
		source.appendChild(elem);
	// A replay skipping ahead: no flight, and none of the layout reads below
	if (GameSpeed.factor === 0)
		return;
	let x = trueOffsetLeft(dest) - trueOffsetLeft(elem) +dest.offsetWidth/2 - elem.offsetWidth;
	let y = trueOffsetTop(dest) - trueOffsetTop(elem) +dest.offsetHeight/2 - elem.offsetHeight/2;
	if (container_dest instanceof Row && container_dest.cards.length !== 0 && !card.isSpecial() ){
		x += (container_dest.getSortedIndex(card) === container_dest.cards.length) ? elem.offsetWidth/2 : -elem.offsetWidth/2;
	}
	if (card.holder.controller instanceof ControllerAI || card.holder.controller instanceof ControllerRemote)
		x += elem.offsetWidth/2;
	if (container_source instanceof Row && container_dest instanceof Grave && !card.isSpecial()) {
		let mid = trueOffset(container_source.elem, true) + container_source.elem.offsetWidth/2;
		x += trueOffset(elem, true) - mid;
	}
	if (container_source instanceof Row && container_dest === player_me.hand)
		y *= 7/8;
	await translate(elem, x, y);
	
	// Returns true if the element is visible in the viewport
	function isInDocument(elem){
		return elem.getBoundingClientRect().width !== 0;
	}
	
	// Returns the true offset of a nested element in the viewport
	function trueOffset(elem, left){
		let total =0
		let curr = elem;
		while (curr){
			total += (left ? curr.offsetLeft : curr.offsetTop);
			curr = curr.parentElement;
		}
		return total;
	}
	function trueOffsetLeft(elem) {	return trueOffset(elem, true); }
	function trueOffsetTop(elem) { return trueOffset(elem, false); }
	
	// Returns the source container's element to transition from
	function getSourceElem(card, source, dest){
		if (source instanceof HandAI)
			return source.hidden_elem;
		if (source instanceof Deck)
			return source.elem.children[Math.max(0, source.elem.children.length-2)];
		return source.elem;
	}

	// Returns the destination container's element to transition to
	function getDestinationElem(card, source, dest){
		if (dest instanceof HandAI)
			return dest.hidden_elem;
		if (card.isSpecial() && dest instanceof Row)
			return dest.elem_special;
		if (dest instanceof Row || dest instanceof Hand || dest instanceof Weather){
			if (dest.cards.length === 0)
				return dest.elem;
			let index = dest.getSortedIndex(card);
			let dcard = dest.cards[index === dest.cards.length ? index-1 : index];
			return dcard.elem;
		}
		return dest.elem;
	}
}

// Translates an element by x from the left and y from the top
async function translate(elem, x, y){
	let vw100 = 100 / document.getElementById("dimensions").offsetWidth;
	x*=vw100;
	y*=vw100 ;
	elem.style.transform = "translate(" + x + "vw, " + y + "vw)";
	let margin = elem.style.marginLeft;
	elem.style.marginRight = -elem.offsetWidth*vw100 + "vw";
	elem.style.marginLeft = "";
	await sleep(499);
	elem.style.transform = "";
	elem.style.position = "";
	elem.style.marginLeft = margin;
	elem.style.marginRight = margin;
}

// Fades out an element until hidden over the duration
async function fadeOut(elem, duration) {
	await fade(false, elem, duration);
}

// Fades in an element until opaque over the duration
async function fadeIn(elem, duration){
	await fade(true, elem, duration);
}

// Fades an element over a duration 
async function fade(fadeIn, elem, dur){
	if (!elem)
		return;
	return new Promise(res => {
		const startingOpacity = toInteger(elem.style.opacity);
		const endOpacity = fadeIn ? 1 : 0;
		const startTime = Date.now();
		const endTime = startTime + dur * GameSpeed.factor;
		if (fadeIn)
			elem.classList.remove('hide');
		// No time to fade (a replay skipping ahead): the progress below would
		// divide by zero and never finish
		if (endTime <= startTime) {
			elem.style.opacity = endOpacity;
			if (!fadeIn)
				elem.classList.add('hide');
			return res();
		}
		const timer = setInterval(() => {
			const currTime = Date.now();
			const op = clamp(startingOpacity, endOpacity, map(startTime, endTime, startingOpacity, endOpacity, currTime));
			elem.style.opacity = op;
			if (op === endOpacity)
			{
				clearInterval(timer);
				if (!fadeIn)
					elem.classList.add('hide');
				res();
			}
		}, DUR_FADE_STEP);
	});
}

//      Get Image paths   
function iconURL(name, ext = "png"){
	return imgURL("icons/" + name, ext);
}
function largeURL(name, ext="jpg"){
	return imgURL("lg/" + name, ext) 
}
function smallURL(name, ext="jpg"){
	return imgURL("sm/" + name, ext);
}
function imgURL(path, ext) {
	return "url('img/" + path + "." + ext + "')";
}

// get sound effect path
function audioURL(name, ext = "mp3") {
	if (typeof name === "string" || name instanceof String)
	{
		if (name.includes('.'))
		{
			return "sfx/" + name; 
		}
	}
	else if (name['name'])
	{
		if (name['ext'])
		{
			ext = name['ext'];
		}
		name = name['name'];
	}
	return "sfx/" + name + "." + ext;
}

// Get audio instance
function getAudio(name, ext = "mp3")
{
	return new Audio(audioURL(name, ext));
}
// Play sound effect
async function playAudio(name, ext = "mp3")
{
	return await asyncAudio(getAudio(name, ext));
}

function asyncAudio(audio)
{
	if (!userInteracted || !audio)
		return
	return new Promise(r => {
		audio.play();
		audio.onended = r;
	});
}

// Pauses execution until the passed number of milliseconds as expired
function sleep(ms) {
  if (GameSpeed.factor === 0)
    return zeroDelay();
  return new Promise(resolve => setTimeout(resolve, ms * GameSpeed.factor));
  //return new Promise(resolve => setTimeout(() => {if (func) func(); return resolve();}, ms));
}

// Suspends execution until the predicate condition is met, checking every ms milliseconds
// Never settles: awaiting it abandons a coroutine whose game has been reset,
// so it can't act on the next game.
function abandon() {
	return new Promise(() => {});
}

function sleepUntil(predicate, ms) {
	return new Promise(resolve => {
		let timer = setInterval( function () {
			if (predicate()) {
				clearInterval(timer);
				resolve();
			}
		}, ms * GameSpeed.factor)
	});
}

/*----------------------------------------------------*/


const eventManager = new EventManager(); 
let userInteracted = false;
var ui = new UI();
var board = new Board();
var weather = new Weather();
var game = new Game();
var player_me, player_op;
AudioManager.init();

ui.enablePlayer(false);
let dm = new DeckMaker();

function requestFullscreen() {
	document.documentElement.requestFullscreen?.().catch(() => {});
}

function toggleFullscreen() {
	if (document.fullscreenElement)
		document.exitFullscreen?.();
	else
		requestFullscreen();
}

function isFullscreen() {
	if (document.fullscreenElement)
		return true;
	return screen && (screen.height - window.innerHeight) <= 2;
}

function setupFullscreenHint(elem) {
	if (!elem)
		return () => {};
	let shown = false;
	let timer = null;
	const hide = () => elem.classList.add("hide");
	const scheduleHide = delay => timer = setTimeout(hide, delay);
	elem.addEventListener("mouseenter", () => clearTimeout(timer), false);
	elem.addEventListener("mouseleave", () => scheduleHide(1000), false);
	elem.querySelector(".fs-hint-text").addEventListener("click", () => {
		requestFullscreen();
		hide();
	}, false);
	elem.querySelector(".fs-hint-close").addEventListener("click", hide, false);
	return () => {
		if (shown || isFullscreen())
			return;
		shown = true;
		elem.classList.remove("hide");
		scheduleHide(5000);
	};
}

const showGameFullscreenHint = setupFullscreenHint(document.getElementById("fullscreen-hint"));
EventManager.gameOpened.bind(showGameFullscreenHint);

const fullscreenToggle = document.getElementById("fullscreen-toggle");
if (fullscreenToggle) {
	fullscreenToggle.addEventListener("click", toggleFullscreen, false);
	const syncFullscreenToggle = () => {
		fullscreenToggle.textContent = isFullscreen() ? I18N.t("deck.exitFullscreen") : I18N.t("deck.fullscreenMode");
	};
	// F11 fullscreen fires resize, not fullscreenchange
	document.addEventListener("fullscreenchange", syncFullscreenToggle);
	window.addEventListener("resize", syncFullscreenToggle);
	// After the page-load translation pass, which resets the label
	document.addEventListener("DOMContentLoaded", syncFullscreenToggle);
}

const matchFullscreenToggle = document.getElementById("match-fullscreen-toggle");
if (matchFullscreenToggle) {
	matchFullscreenToggle.addEventListener("click", toggleFullscreen, false);
	const syncMatchFullscreenToggle = () => {
		matchFullscreenToggle.title = isFullscreen() ? I18N.t("deck.exitFullscreen") : I18N.t("deck.fullscreenMode");
		matchFullscreenToggle.setAttribute("data-title", matchFullscreenToggle.title);
		matchFullscreenToggle.classList.toggle("is-fullscreen", isFullscreen());
	};
	document.addEventListener("fullscreenchange", syncMatchFullscreenToggle);
	window.addEventListener("resize", syncMatchFullscreenToggle);
	document.addEventListener("DOMContentLoaded", syncMatchFullscreenToggle);
	syncMatchFullscreenToggle();
}

const lobbyFullscreenToggle = document.getElementById("lobby-fullscreen-toggle");
if (lobbyFullscreenToggle) {
	lobbyFullscreenToggle.addEventListener("click", toggleFullscreen, false);
	const syncLobbyFullscreenToggle = () => {
		lobbyFullscreenToggle.title = isFullscreen() ? I18N.t("deck.exitFullscreen") : I18N.t("deck.fullscreenMode");
		lobbyFullscreenToggle.setAttribute("data-title", lobbyFullscreenToggle.title);
		lobbyFullscreenToggle.classList.toggle("fade", !isFullscreen());
	};
	document.addEventListener("fullscreenchange", syncLobbyFullscreenToggle);
	window.addEventListener("resize", syncLobbyFullscreenToggle);
	document.addEventListener("DOMContentLoaded", syncLobbyFullscreenToggle);
	syncLobbyFullscreenToggle();
}


document.addEventListener('click', () => userInteracted = true, { once: true });
class KeyboardControls {
	constructor() {
		this.inGame = false;
		this.focusEl = null;
		this.focusFromHover = false;   // was the current focus set by the mouse?
		this.passTimer = null;         // hold-to-pass timer
		this.passHeld = false;         // guards against keydown auto-repeat
		this.main = document.getElementsByTagName("main")[0];
		this.passBtn = document.getElementById("pass-button");
		this.legend = document.getElementById("keybind-legend");
		this.toggleBtn = document.getElementById("toggle-keybinds");
		this.toggleBtn?.addEventListener("click", () => this.toggleLegend());
		this.legend?.querySelector(".kb-legend-close")?.addEventListener("click", () => this.hideLegend());

		EventManager.gameOpened.bind(() => {
			this.inGame = true;
			this.clearFocus();
			this.toggleBtn?.classList.remove("deck-menu");
		});
		EventManager.customizationOpened.bind(() => {
			this.inGame = false;
			this.clearFocus();
			this.endPassHold();
			this.hideLegend();
			this.toggleBtn?.classList.add("deck-menu");
		});

		document.addEventListener("keydown", e => this.onKey(e));
		document.addEventListener("keyup", e => this.onKeyUp(e));
		window.addEventListener("blur", () => this.endPassHold());
		document.addEventListener("click", () => this.clearFocus(), true);
		document.addEventListener("mouseover", e => this.onHoverIn(e));
		document.addEventListener("mouseout", e => this.onHoverOut(e));
	}

	get active() {
		if (!this.inGame || Carousel.curr || Popup.curr || game.state === GameState.END_SCREEN)
			return false;
		return this.main && !this.main.classList.contains("noclick");
	}

	get placing() { return ui.previewCard !== null; }

	onKey(e) {
		if (e.ctrlKey || e.metaKey || e.altKey)
			return;
		const tag = e.target?.tagName;
		if (e.target?.isContentEditable || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT")
			return;

		// Single-character keys are matched case-insensitively so WASD etc. work
		const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;

		// Legend toggle works any time we are in a match (even between turns).
		if ((k === "h" || k === "?") && this.inGame && !Carousel.curr && !Popup.curr) {
			e.preventDefault();
			this.toggleLegend();
			return;
		}
		// Chat works on either player's turn, so it doesn't wait for this.active
		if (k === "t" && this.inGame && !this.legendOpen() && ChatLog.focusInput()) {
			e.preventDefault();
			return;
		}
		if (this.legendOpen()) {
			// The legend sits on top: keep keys from reaching the carousel's
			// own handler underneath (e.g. Escape cancelling the redraw)
			e.stopImmediatePropagation();
			if (k === "Escape" || k === "q" || k === "Backspace") {
				e.preventDefault();
				this.hideLegend();
			}
			return;
		}

		// Results closed to look at the final board: Escape brings them back.
		// An open card viewer handles Escape itself and closes first (its
		// handler may run before or after this one).
		if (game.viewingBoard) {
			if ((k === "Escape" || k === "q" || k === "Backspace") && !e.defaultPrevented && !Carousel.curr && !Popup.curr) {
				e.preventDefault();
				game.showEndScreen();
			}
			return;
		}

		// Replay controls take the keys while a replay plays
		if (mp.replay && ReplayUI.isOpen()) {
			if (!Carousel.curr && !Popup.curr && ReplayUI.onKey(k, e))
				e.preventDefault();
			return;
		}

		if (!this.active)
			return;

		switch (k) {
			case "ArrowLeft":  case "a": e.preventDefault(); this.placing ? this.moveTarget(-1) : this.moveHand(-1); break;
			case "ArrowRight": case "d": e.preventDefault(); this.placing ? this.moveTarget( 1) : this.moveHand( 1); break;
			case "ArrowUp":    case "w": e.preventDefault(); if (this.placing) this.moveTarget(-1); break;
			case "ArrowDown":  case "s": e.preventDefault(); if (this.placing) this.moveTarget( 1); break;
			case "Enter":
			case " ":                    e.preventDefault(); this.confirm(); break;
			case "q": case "Backspace": case "Escape": e.preventDefault(); this.cancel(); break;
			case "p": case "f":          e.preventDefault(); this.startPassHold(); break;
			case "l": case "e":          e.preventDefault(); this.leader(); break;
		}
	}

	// Pass keys (P / F) must be HELD to fire, so user can never surrender accidentally
	onKeyUp(e) {
		if (e.key.length !== 1)
			return;
		const k = e.key.toLowerCase();
		if (k === "p" || k === "f")
			this.endPassHold();
	}

	handCards() { return [...document.querySelectorAll("#hand-row > .card")]; }

	targets() {
		if (this.placing && ui.previewCard.name === "Decoy")
			return [...document.querySelectorAll(".row-selectable .card")]
				.filter(el => !el.classList.contains("noclick"));
		return [...document.querySelectorAll(".row-selectable")];
	}

	candidates() { return this.placing ? this.targets() : this.handCards(); }

	clearFocus() {
		document.querySelectorAll(".kb-focus").forEach(el => el.classList.remove("kb-focus"));
		this.focusEl = null;
		this.focusFromHover = false;
	}

	setFocus(el, fromHover = false) {
		this.clearFocus();
		if (!el)
			return;
		el.classList.add("kb-focus");
		this.focusEl = el;
		this.focusFromHover = fromHover;
		if (!fromHover)
			el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
	}

	onHoverIn(e) {
		if (!this.active)
			return;
		const cands = this.candidates();
		let node = e.target;
		while (node && node.nodeType === 1) {
			if (cands.includes(node)) {
				if (node !== this.focusEl)
					this.setFocus(node, true);
				return;
			}
			node = node.parentElement;
		}
	}

	onHoverOut(e) {
		if (!this.focusEl || !this.focusFromHover)
			return;
		if (this.focusEl.contains(e.relatedTarget))
			return;
		if (this.focusEl === e.target || this.focusEl.contains(e.target))
			this.clearFocus();
	}

	step(list, dir) {
		if (!list.length)
			return;
		let i = list.indexOf(this.focusEl);
		i = (i === -1) ? (dir > 0 ? 0 : list.length - 1)
		               : (i + dir + list.length) % list.length;
		if (list[i] !== this.focusEl)
			AudioManager.playSFX('ui_card');
		this.setFocus(list[i]);
	}

	moveHand(dir)   { this.step(this.handCards(), dir); }
	moveTarget(dir) { this.step(this.targets(),  dir); }

	confirm() {
		const list = this.candidates();
		if (!list.length)
			return;
		if (!list.includes(this.focusEl)) {
			this.setFocus(list[0]);
			return;
		}
		const wasPlacing = this.placing;
		const el = this.focusEl;
		this.clearFocus();
		el.click();
		if (!wasPlacing && this.placing) {
			const targets = this.targets();
			if (targets.length)
				this.setFocus(targets[0]);
		}
	}

	cancel() {
		if (this.placing) {
			// A forced row choice (agile medic revive, Skellige round 3) can't
			// be backed out of; the mouse doesn't allow closing it either
			if (game.placedEffectsActive)
				return;
			ui.cancel();
			this.clearFocus();
			return;
		}
		// Nothing left to cancel at this level -- exit the match.
		this.clearFocus();
		game.exitGame();
	}
	startPassHold() {
		// Like the mouse, can't pass while a card is selected for placing
		if (!this.passBtn || this.passBtn.classList.contains("noclick") || this.passHeld || this.placing)
			return;
		this.passHeld = true;
		this.passBtn.classList.add("kb-pass-hold");   // the 1s fill animation
		this.passTimer = setTimeout(() => {
			this.passTimer = null;
			this.endPassHold();
			if (this.active && !this.placing) {
				this.clearFocus();
				this.passBtn.click();
			}
		}, 1000);
	}

	endPassHold() {
		this.passHeld = false;
		if (this.passTimer) {
			clearTimeout(this.passTimer);
			this.passTimer = null;
		}
		this.passBtn?.classList.remove("kb-pass-hold");
	}

	leader() {
		const el = player_me?.elem_leader;
		if (el && !el.classList.contains("noclick")) {
			this.clearFocus();
			el.click();
		}
	}

	legendOpen()   { return this.legend && !this.legend.classList.contains("hide"); }
	toggleLegend() { this.legendOpen() ? this.hideLegend() : this.showLegend(); }
	showLegend()   { this.legend?.classList.remove("hide"); }
	hideLegend()   { this.legend?.classList.add("hide"); }
}

var keyboard = new KeyboardControls();
