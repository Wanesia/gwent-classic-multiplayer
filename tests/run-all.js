// Test runner: checks the relay + HTTP servers are already running, then runs
// every suite in order. It does NOT start or stop any servers — you control
// those yourself. If a server is missing, it prints the command to start it
// and exits. Invoked via `npm test`.
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const HTTP_PORT = 8077;
const RELAY_PORT = 8765;

const SUITES = [
	'relay-protocol.js',   // server: room create/join/relay
	'player-stats.js',     // server: anonymous player counts saved and reported (own relay on :8766)
	'e2e-singleplayer.js', // vs-AI
	'e2e-deck-filters.js', // deck builder filter tabs for the collection and the deck
	'e2e-deck-tabs.js',    // the game in several tabs: decks saved in one reach the others, online stays in sync
	'e2e-muster.js',       // muster: highlight, fly from own slot, one card at a time
	'e2e-redraw.js',       // redraw: cards sent back go under the deck, can't come straight back
	'e2e-inspect.js',      // looking at discards, leaders, rows on the opponent's turn
	'e2e-multiplayer.js',  // full online match, checksums, disconnect
	'e2e-muster-online.js', // online muster resolves identically on both clients
	'e2e-skellige-leaders.js', // Harald, Arnjolf and Eist: online on both clients, AI use, deck builder, translations
	'e2e-quickmatch.js',   // find-opponent pairing, search screen, cancel
	'e2e-presence.js',     // who's around: menu online count, someone waiting, instant match from the menu, heartbeat screens
	'e2e-maintenance.js',  // restart notice: relay frame, presence, countdown banner, cancel (own relay on :8767)
	'e2e-rematch.js',      // re-ready + mid-game exit
	'e2e-afk.js',          // AFK turns: notices, passing the round for the AFK player
	'e2e-chat.js',         // quick chat opt-in, rate limits, no desync
	'e2e-text-chat.js',    // text chat: settings cog, log, sanitizing, mute, shortcuts
	'e2e-player-names.js', // optional names: board, chat log, history, replays, names off, imports
	'e2e-player-pics.js',  // portraits: picker, board, sent as readied, hidden with names, history/replays, vs Computer, unknown ids
	'e2e-music.js',        // music panel: no YouTube until play, volume, tracks, prev/next
	'e2e-history.js',      // match history: results, window, export/import, full storage
	'e2e-replay.js',       // recorded matches replay to the same state (vs AI and online)
	'e2e-replay-ui.js',    // replay player: controls, seeking, leaving, downloading a match
	'e2e-replay-reveal.js', // replay: the opponent's hand, card choices shown, same match either way
];

// Resolves true if something is already accepting connections on the port.
function isPortOpen(port) {
	return new Promise((resolve) => {
		const socket = net.connect(port, '127.0.0.1');
		socket.once('connect', () => { socket.destroy(); resolve(true); });
		socket.once('error', () => { socket.destroy(); resolve(false); });
	});
}

function run(cmd, cmdArgs) {
	return new Promise((resolve) => {
		const child = spawn(cmd, cmdArgs, { stdio: 'inherit' });
		child.on('exit', (code) => resolve(code === null ? 1 : code));
		child.on('error', () => resolve(1));
	});
}

(async () => {
	const [relayUp, httpUp] = await Promise.all([isPortOpen(RELAY_PORT), isPortOpen(HTTP_PORT)]);
	if (!relayUp || !httpUp) {
		console.error('Required servers are not running. Start them first, then re-run `npm test`:\n');
		if (!relayUp)
			console.error('  relay  (:' + RELAY_PORT + '):  node ' + path.join('..', 'server', 'server.js'));
		if (!httpUp)
			console.error('  http   (:' + HTTP_PORT + '):  python3 -m http.server ' + HTTP_PORT + ' --directory ..');
		console.error('\nTip: run each in its own terminal (from the tests/ directory), or background them with `&`.');
		process.exit(1);
	}

	let failed = false;
	for (const suite of SUITES) {
		console.log('\n=== ' + suite + ' ===');
		const code = await run('node', [path.join(__dirname, suite)]);
		if (code !== 0) failed = true;
	}

	console.log('\n' + (failed ? 'SUITES FAILED' : 'ALL SUITES PASSED'));
	process.exit(failed ? 1 : 0);
})();
