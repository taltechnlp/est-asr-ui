// Public API for simultaneous (streaming) translation with
// TalTechNLP/Hunyuan-MT-7B-simul-et-en-ru-uk. Runs under bun as pm2 app `simul-mt` on
// tekst-front; nginx publishes it at https://tekstiks.ee/translate/ (see README.md).
//
// The model runs on a GPU node in Slurm job `simul-mt` (simul_mt.sbatch). The job is
// submitted when a request needs it and scancelled after SIMUL_MT_IDLE_S without
// translation traffic, so the GPU is only held while the API is in use.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import process from 'node:process';

const env = process.env;
const PORT = Number(env.SIMUL_MT_PORT || 5190);
const HOST = env.SIMUL_MT_HOST || '127.0.0.1';
const ROOT = env.SIMUL_MT_ROOT || '/slurm-share/aivo/simul-mt';
const SBATCH = env.SIMUL_MT_SBATCH || new URL('./simul_mt.sbatch', import.meta.url).pathname;
const JOB_NAME = env.SIMUL_MT_JOB_NAME || 'simul-mt';
// llama-server's port on the GPU node, as in simul_mt.sbatch
const LLAMA_PORT = Number(env.SIMUL_MT_LLAMA_PORT || 8095);
// Release the GPU after this long without translation activity
const IDLE_S = Number(env.SIMUL_MT_IDLE_S || 600);
// How long an HTTP request waits for the GPU job before answering 503
const HTTP_WAIT_S = Number(env.SIMUL_MT_HTTP_WAIT_S || 90);
// How long a stream waits for the GPU job before dropping its queued chunks
const STREAM_WAIT_S = Number(env.SIMUL_MT_STREAM_WAIT_S || 300);
// A running job whose llama-server is not healthy for this long is cancelled
const STARTUP_TIMEOUT_S = Number(env.SIMUL_MT_STARTUP_TIMEOUT_S || 300);
const MAX_SESSIONS = Number(env.SIMUL_MT_MAX_SESSIONS || 200);
// Client API keys, one `<key> <client name>` per line; re-read when the file changes
const KEYS_FILE = env.SIMUL_MT_KEYS_FILE || `${env.HOME}/simul-mt-keys`;

// The setup of the EACL 2026 demo: 5-word chunks, the last 10 chunk/translation turns
const DEFAULT_CHUNK_WORDS = 5;
const MIN_CHUNK_WORDS = 3;
const MAX_CHUNK_WORDS = 10;
const HISTORY_TURNS = 10;
const MAX_TEXT_CHARS = 4000;
const MAX_CHUNK_TEXT_WORDS = 60;
const MAX_BACKLOG_WORDS = 600;
const N_PREDICT = 256;

const LANGS = { et: 'Estonian', en: 'English', ru: 'Russian', uk: 'Ukrainian' } as const;
type Lang = keyof typeof LANGS;
// Estonian <-> English, Russian, Ukrainian (the directions the model was finetuned on)
const PAIRS = ['et-en', 'en-et', 'et-ru', 'ru-et', 'et-uk', 'uk-et'];

type Turn = { source: string; target: string };
type Endpoint = { host: string; port: number };
type GpuState = 'off' | 'queued' | 'starting' | 'ready';

const log = (...parts: unknown[]) => console.log(new Date().toISOString(), ...parts);

class ApiError extends Error {
	constructor(
		public status: number,
		public code: string,
		message: string
	) {
		super(message);
	}
}

function parseLang(value: unknown): Lang | null {
	if (typeof value !== 'string') return null;
	const code = value.toLowerCase() === 'ua' ? 'uk' : value.toLowerCase();
	return code in LANGS ? (code as Lang) : null;
}

function parsePair(source: unknown, target: unknown): [Lang, Lang] {
	const src = parseLang(source);
	const tgt = parseLang(target);
	if (!src || !tgt || !PAIRS.includes(`${src}-${tgt}`)) {
		throw new ApiError(400, 'unsupported_pair', `Supported pairs: ${PAIRS.join(', ')}`);
	}
	return [src, tgt];
}

// Text goes into a raw prompt that llama-server parses for special tokens, so break up
// anything that looks like one (<|eos|>, [PAD123]) before it reaches the model.
function clean(text: string): string {
	return text
		.replace(/<\|/g, '<')
		.replace(/\|>/g, '>')
		.replace(/\[PAD(\d+)\]/g, '[PAD $1]')
		.replace(/\s+/g, ' ')
		.replace(/ ([.,!?])/g, '$1')
		.trim();
}

// LLaMA-Factory's "hunyuan" template, which the model was finetuned with: <|startoftext|>
// only at the start, then user<|extra_0|>assistant<|eos|> per turn. llama-server does not
// add a BOS token for this vocab.
function buildPrompt(src: Lang, tgt: Lang, history: Turn[], chunk: string): string {
	const system =
		`You are a professional ${LANGS[src]}-to-${LANGS[tgt]} simultaneous interpreter. ` +
		`Translate the following conversations into ${LANGS[tgt]}`;
	let prompt = `<|startoftext|>${system}<|extra_4|>`;
	for (const turn of history.slice(-HISTORY_TURNS)) {
		prompt += `${turn.source}<|extra_0|>${turn.target}<|eos|>`;
	}
	return `${prompt}${chunk}<|extra_0|>`;
}

async function run(cmd: string[]): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited
	]);
	return { code, out: out.trim(), err: err.trim() };
}

const GONE_STATES = new Set([
	'BOOT_FAIL',
	'CANCELLED',
	'COMPLETED',
	'COMPLETING',
	'DEADLINE',
	'FAILED',
	'NODE_FAIL',
	'OUT_OF_MEMORY',
	'PREEMPTED',
	'TIMEOUT'
]);

type Waiter = {
	resolve: (ep: Endpoint) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
};

// Owns the Slurm job: submits it on demand, tracks it to readiness and releases it when idle.
class GpuJob {
	jobId: string | null = null;
	state: GpuState = 'off';
	endpoint: Endpoint | null = null;
	lastActivity = Date.now();
	inflight = 0;
	private apiKey = '';
	private phaseSince = 0;
	private submittedAt = 0;
	private lastSubmit = 0;
	private submitting: Promise<void> | null = null;
	private waiters = new Set<Waiter>();
	private nodeAddrs = new Map<string, string>();
	private ticking = false;
	private onChange: (state: GpuState) => void;

	constructor(onChange: (state: GpuState) => void) {
		this.onChange = onChange;
	}

	get key(): string {
		if (!this.apiKey) this.apiKey = readFileSync(`${ROOT}/api-key`, 'utf8').trim();
		return this.apiKey;
	}

	async init() {
		const res = await run(['squeue', '--me', '--name', JOB_NAME, '-h', '-o', '%i %T']);
		const jobs = res.out
			.split('\n')
			.filter(Boolean)
			.map((line) => line.split(' '));
		jobs.sort((a, b) => Number(b[1] === 'RUNNING') - Number(a[1] === 'RUNNING'));
		if (jobs.length) {
			this.jobId = jobs[0][0];
			this.setState('queued');
			log(`adopted job ${this.jobId} (${jobs[0][1]})`);
			for (const [id] of jobs.slice(1)) {
				log(`cancelling extra job ${id}`);
				await run(['scancel', id]);
			}
		}
		this.loop();
	}

	touch() {
		this.lastActivity = Date.now();
	}

	idleReleaseIn(): number | null {
		if (!this.jobId) return null;
		return Math.max(0, Math.round(IDLE_S - (Date.now() - this.lastActivity) / 1000));
	}

	// Resolves with the llama-server endpoint, submitting the job first if there is none.
	async ready(waitS: number): Promise<Endpoint> {
		this.touch();
		if (this.state === 'ready' && this.endpoint) return this.endpoint;
		if (!this.jobId) await this.submit();
		return new Promise((resolve, reject) => {
			const waiter: Waiter = {
				resolve,
				reject,
				timer: setTimeout(() => {
					this.waiters.delete(waiter);
					reject(
						this.state === 'queued'
							? new ApiError(503, 'gpu_busy', 'All GPUs are in use; the request is queued')
							: new ApiError(503, 'gpu_starting', 'The translation model is still starting')
					);
				}, waitS * 1000)
			};
			this.waiters.add(waiter);
		});
	}

	// Called when a request to llama-server fails, so the next tick re-checks it.
	suspect() {
		if (this.state === 'ready') {
			log(`llama-server on job ${this.jobId} stopped answering`);
			this.setState('starting');
			this.phaseSince = Date.now();
		}
	}

	private setState(state: GpuState) {
		if (state === this.state) return;
		this.state = state;
		this.onChange(state);
	}

	private submit(): Promise<void> {
		if (this.submitting) return this.submitting;
		this.submitting = (async () => {
			// Keeps a job that dies at startup from being resubmitted in a tight loop
			const wait = this.lastSubmit + 10_000 - Date.now();
			if (wait > 0) await Bun.sleep(wait);
			this.lastSubmit = Date.now();
			const res = await run(['sbatch', '--parsable', '--job-name', JOB_NAME, SBATCH]);
			if (res.code !== 0) {
				log(`sbatch failed: ${res.err || res.out}`);
				throw new ApiError(503, 'gpu_unavailable', 'Could not start the translation model');
			}
			this.jobId = res.out.split(';')[0];
			this.submittedAt = Date.now();
			this.endpoint = null;
			this.setState('queued');
			log(`submitted job ${this.jobId}`);
		})().finally(() => {
			this.submitting = null;
		});
		return this.submitting;
	}

	private reset(reason: string) {
		log(`job ${this.jobId} ${reason}`);
		this.jobId = null;
		this.endpoint = null;
		this.setState('off');
	}

	private async healthy(ep: Endpoint): Promise<boolean> {
		try {
			const res = await fetch(`http://${ep.host}:${ep.port}/health`, {
				signal: AbortSignal.timeout(3000)
			});
			return res.ok;
		} catch {
			return false;
		}
	}

	// The job's node name (gpu2) does not resolve on tekst-front; its NodeAddr does.
	private async nodeEndpoint(node: string): Promise<Endpoint | null> {
		if (!this.nodeAddrs.has(node)) {
			const res = await run(['scontrol', 'show', 'node', node]);
			const addr = /NodeAddr=(\S+)/.exec(res.out)?.[1];
			if (!addr) return null;
			this.nodeAddrs.set(node, addr);
		}
		return { host: this.nodeAddrs.get(node)!, port: LLAMA_PORT };
	}

	private async loop() {
		for (;;) {
			try {
				await this.tick();
			} catch (err) {
				log('tick failed:', err);
			}
			await Bun.sleep(this.state === 'ready' || this.state === 'off' ? 10_000 : 1500);
		}
	}

	async tick() {
		if (this.ticking) return;
		this.ticking = true;
		try {
			await this.check();
		} finally {
			this.ticking = false;
		}
	}

	private async check() {
		const now = Date.now();
		if (this.jobId && this.inflight === 0 && now - this.lastActivity > IDLE_S * 1000) {
			await run(['scancel', this.jobId]);
			this.reset(`released after ${IDLE_S} s without activity`);
		}
		if (!this.jobId) {
			// Demand arrived while the job was gone (it failed or hit its time limit)
			if (this.waiters.size) await this.submit().catch(() => this.rejectWaiters());
			return;
		}
		const res = await run(['squeue', '-j', this.jobId, '-h', '-o', '%T %N']);
		if (res.code !== 0 && !/Invalid job id/i.test(res.err)) {
			log(`squeue failed: ${res.err}`);
			return;
		}
		const [slurmState = '', node = ''] = res.code === 0 ? res.out.split(' ') : [];
		if (!slurmState || GONE_STATES.has(slurmState)) {
			this.reset(`ended (${slurmState || 'gone'})`);
			return;
		}
		if (slurmState !== 'RUNNING') {
			this.setState('queued');
			return;
		}
		if (this.state === 'ready' && this.endpoint) {
			if (!(await this.healthy(this.endpoint))) this.suspect();
			return;
		}
		if (this.state !== 'starting') {
			this.setState('starting');
			this.phaseSince = now;
		}
		const ep = await this.nodeEndpoint(node);
		if (ep && (await this.healthy(ep))) {
			this.endpoint = ep;
			this.setState('ready');
			const since = this.submittedAt
				? ` ${Math.round((now - this.submittedAt) / 1000)} s after submit`
				: '';
			log(`job ${this.jobId} ready on ${ep.host}:${ep.port}${since}`);
			for (const waiter of this.waiters) {
				clearTimeout(waiter.timer);
				waiter.resolve(ep);
			}
			this.waiters.clear();
		} else if (now - this.phaseSince > STARTUP_TIMEOUT_S * 1000) {
			await run(['scancel', this.jobId]);
			this.reset(`cancelled: llama-server not healthy after ${STARTUP_TIMEOUT_S} s`);
		}
	}

	private rejectWaiters() {
		for (const waiter of this.waiters) {
			clearTimeout(waiter.timer);
			waiter.reject(new ApiError(503, 'gpu_unavailable', 'Could not start the translation model'));
		}
		this.waiters.clear();
	}
}

async function translateChunk(
	src: Lang,
	tgt: Lang,
	history: Turn[],
	chunk: string,
	waitS: number
): Promise<string> {
	const prompt = buildPrompt(src, tgt, history, chunk);
	for (let attempt = 0; ; attempt++) {
		const ep = await gpu.ready(waitS);
		gpu.inflight++;
		try {
			const res = await fetch(`http://${ep.host}:${ep.port}/completion`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gpu.key}` },
				body: JSON.stringify({ prompt, n_predict: N_PREDICT, temperature: 0, cache_prompt: true }),
				signal: AbortSignal.timeout(30_000)
			});
			if (!res.ok) {
				throw new ApiError(502, 'model_error', `llama-server answered ${res.status}`);
			}
			const data = (await res.json()) as { content?: string };
			return String(data.content ?? '')
				.replace(/<\|[a-z0-9_]+\|>/g, '')
				.trim();
		} catch (err) {
			if (attempt >= 1 || err instanceof ApiError) throw err;
			// Connection refused or timed out: the job may have just ended. Re-check and retry once.
			gpu.suspect();
			await gpu.tick();
		} finally {
			gpu.inflight--;
			gpu.touch();
		}
	}
}

// ---------------------------------------------------------------------------
// WebSocket streams

type QueueItem = { seq: number; text: string } | { flush: true };

type Session = {
	id: number;
	src: Lang | null;
	tgt: Lang | null;
	chunkWords: number;
	words: string[];
	history: Turn[];
	queue: QueueItem[];
	queuedWords: number;
	busy: boolean;
	seq: number;
	epoch: number;
	chunks: number;
	latencyMs: number;
	openedAt: number;
	client: string;
};

type Socket = import('bun').ServerWebSocket<Session>;

const sockets = new Set<Socket>();
let nextSessionId = 1;

function send(ws: Socket, msg: object) {
	if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

const gpu = new GpuJob((state) => {
	log(`gpu ${state}`);
	for (const ws of sockets) if (ws.data.src) send(ws, { type: 'status', gpu: state });
});

function enqueueChunks(ws: Socket, all: boolean) {
	const s = ws.data;
	while (s.words.length >= s.chunkWords || (all && s.words.length)) {
		const words = s.words.splice(0, s.chunkWords);
		s.queue.push({ seq: s.seq++, text: words.join(' ') });
		s.queuedWords += words.length;
	}
}

async function pump(ws: Socket) {
	const s = ws.data;
	if (s.busy) return;
	s.busy = true;
	try {
		while (s.queue.length && ws.readyState === 1) {
			const item = s.queue.shift()!;
			if ('flush' in item) {
				send(ws, { type: 'flushed' });
				continue;
			}
			s.queuedWords -= item.text.split(' ').length;
			const epoch = s.epoch;
			const started = Date.now();
			try {
				const text = await translateChunk(s.src!, s.tgt!, s.history, item.text, STREAM_WAIT_S);
				// A `start` while the chunk was in flight resets the stream; drop the stale result
				if (epoch !== s.epoch) continue;
				s.history.push({ source: item.text, target: text });
				if (s.history.length > HISTORY_TURNS) s.history.shift();
				s.chunks++;
				s.latencyMs += Date.now() - started;
				send(ws, { type: 'translation', seq: item.seq, source: item.text, text });
			} catch (err) {
				if (epoch !== s.epoch) continue;
				const e = err instanceof ApiError ? err : new ApiError(502, 'model_error', String(err));
				log(`session ${s.id}: chunk ${item.seq} failed: ${e.code} ${e.message}`);
				send(ws, { type: 'error', code: e.code, message: e.message, seq: item.seq });
				if (e.code.startsWith('gpu_')) {
					// Waited STREAM_WAIT_S already; do not make the next chunks wait as long again
					s.queue = s.queue.filter((q) => 'flush' in q);
					s.queuedWords = 0;
				}
			}
		}
	} finally {
		s.busy = false;
	}
}

function handleMessage(ws: Socket, raw: string | Buffer) {
	const s = ws.data;
	let msg: Record<string, unknown>;
	try {
		msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
		if (!msg || typeof msg !== 'object') throw new Error();
	} catch {
		send(ws, { type: 'error', code: 'bad_message', message: 'Messages must be JSON objects' });
		return;
	}
	try {
		switch (msg.type) {
			case 'start': {
				const [src, tgt] = parsePair(msg.source, msg.target);
				const chunkWords =
					msg.chunk_words === undefined ? DEFAULT_CHUNK_WORDS : Number(msg.chunk_words);
				if (
					!Number.isInteger(chunkWords) ||
					chunkWords < MIN_CHUNK_WORDS ||
					chunkWords > MAX_CHUNK_WORDS
				) {
					throw new ApiError(
						400,
						'bad_chunk_words',
						`chunk_words must be an integer from ${MIN_CHUNK_WORDS} to ${MAX_CHUNK_WORDS}`
					);
				}
				Object.assign(s, {
					src,
					tgt,
					chunkWords,
					words: [],
					history: [],
					queue: [],
					queuedWords: 0
				});
				s.epoch++;
				send(ws, {
					type: 'started',
					source: src,
					target: tgt,
					chunk_words: chunkWords,
					gpu: gpu.state
				});
				// Warm the GPU up while the speaker gets going
				gpu.ready(STREAM_WAIT_S).catch(() => {});
				return;
			}
			case 'text': {
				if (!s.src) throw new ApiError(400, 'not_started', 'Send a start message first');
				if (typeof msg.text !== 'string' || msg.text.length > MAX_TEXT_CHARS) {
					throw new ApiError(
						400,
						'bad_text',
						`text must be a string of at most ${MAX_TEXT_CHARS} characters`
					);
				}
				const words = clean(msg.text).split(' ').filter(Boolean);
				if (s.words.length + s.queuedWords + words.length > MAX_BACKLOG_WORDS) {
					throw new ApiError(
						429,
						'backlog',
						`More than ${MAX_BACKLOG_WORDS} words are waiting; the text was dropped`
					);
				}
				gpu.touch();
				s.words.push(...words);
				enqueueChunks(ws, false);
				break;
			}
			case 'flush': {
				if (!s.src) throw new ApiError(400, 'not_started', 'Send a start message first');
				enqueueChunks(ws, true);
				s.queue.push({ flush: true });
				break;
			}
			default:
				throw new ApiError(400, 'bad_message', 'type must be start, text or flush');
		}
		pump(ws);
	} catch (err) {
		const e = err instanceof ApiError ? err : new ApiError(500, 'internal', String(err));
		send(ws, { type: 'error', code: e.code, message: e.message });
	}
}

// ---------------------------------------------------------------------------
// HTTP

const API_DOCS = readFileSync(new URL('./API.md', import.meta.url), 'utf8');

const CORS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
	'Access-Control-Allow-Headers': 'Authorization, Content-Type'
};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// Maps key hashes to client names. A missing or empty file lets nobody in.
class ClientKeys {
	private byHash = new Map<string, string>();
	private mtime = -1;
	private checkedAt = 0;

	lookup(key: string): string | null {
		if (Date.now() - this.checkedAt > 5000) this.reload();
		return this.byHash.get(sha256(key)) ?? null;
	}

	private reload() {
		this.checkedAt = Date.now();
		let mtime = 0;
		try {
			mtime = statSync(KEYS_FILE).mtimeMs;
		} catch {
			// no file: no keys
		}
		if (mtime === this.mtime) return;
		this.mtime = mtime;
		const byHash = new Map<string, string>();
		const lines = mtime ? readFileSync(KEYS_FILE, 'utf8').split('\n') : [];
		for (const line of lines) {
			const [key, ...name] = line.replace(/#.*/, '').trim().split(/\s+/);
			if (key) byHash.set(sha256(key), name.join(' ') || 'unnamed');
		}
		this.byHash = byHash;
		log(`loaded ${byHash.size} client keys from ${KEYS_FILE}`);
	}
}

const clientKeys = new ClientKeys();

// Browsers cannot set headers on a WebSocket, so the key may also come as ?api_key=
function authorize(req: Request, url: URL): string {
	const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
	const key = bearer ?? url.searchParams.get('api_key') ?? '';
	const client = key ? clientKeys.lookup(key) : null;
	if (!client) {
		throw new ApiError(
			401,
			'unauthorized',
			'A valid API key is required: Authorization: Bearer <key>'
		);
	}
	return client;
}

function json(status: number, body: object, headers: Record<string, string> = {}) {
	return Response.json(body, { status, headers: { ...CORS, ...headers } });
}

function errorResponse(err: unknown) {
	const e = err instanceof ApiError ? err : new ApiError(500, 'internal', 'Internal error');
	if (!(err instanceof ApiError)) log('request failed:', err);
	const headers: Record<string, string> =
		e.status === 503
			? { 'Retry-After': '15' }
			: e.status === 401
				? { 'WWW-Authenticate': 'Bearer' }
				: {};
	const body = { error: e.code, message: e.message, ...(e.status === 503 && { gpu: gpu.state }) };
	return json(e.status, body, headers);
}

function status() {
	return {
		gpu: gpu.state,
		idle_release_in_s: gpu.idleReleaseIn(),
		idle_timeout_s: IDLE_S,
		streams: sockets.size,
		pairs: PAIRS,
		chunk_words: DEFAULT_CHUNK_WORDS,
		history_turns: HISTORY_TURNS
	};
}

function parseHistory(value: unknown): Turn[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new ApiError(400, 'bad_history', 'history must be an array');
	return value.slice(-HISTORY_TURNS).map((turn) => {
		const source = turn?.source;
		const target = turn?.translation ?? turn?.target;
		if (
			typeof source !== 'string' ||
			typeof target !== 'string' ||
			source.length > 1000 ||
			target.length > 2000
		) {
			throw new ApiError(
				400,
				'bad_history',
				'history items need string source and translation fields (at most 1000/2000 characters)'
			);
		}
		return { source: clean(source), target: clean(target) };
	});
}

async function chunkEndpoint(req: Request) {
	let body: Record<string, unknown>;
	try {
		body = await req.json();
	} catch {
		throw new ApiError(400, 'bad_json', 'The body must be a JSON object');
	}
	const [src, tgt] = parsePair(body?.source, body?.target);
	if (typeof body.text !== 'string') throw new ApiError(400, 'bad_text', 'text must be a string');
	const text = clean(body.text);
	if (!text || text.length > 1000 || text.split(' ').length > MAX_CHUNK_TEXT_WORDS) {
		throw new ApiError(
			400,
			'bad_text',
			`text must have 1 to ${MAX_CHUNK_TEXT_WORDS} words and at most 1000 characters`
		);
	}
	const history = parseHistory(body.history);
	const translation = await translateChunk(src, tgt, history, text, HTTP_WAIT_S);
	return json(200, { source: text, translation });
}

const server = Bun.serve<Session, object>({
	hostname: HOST,
	port: PORT,
	// A cold start can make /v1/chunk wait up to HTTP_WAIT_S
	idleTimeout: Math.min(255, HTTP_WAIT_S + 40),
	async fetch(req, server) {
		const url = new URL(req.url);
		const path = url.pathname.replace(/\/+$/, '') || '/';
		try {
			if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
			if (path === '/healthz') return json(200, { ok: true });
			if ((path === '/v1' || path === '/') && req.method === 'GET') {
				return new Response(API_DOCS, {
					headers: { ...CORS, 'Content-Type': 'text/markdown; charset=utf-8' }
				});
			}
			const client = authorize(req, url);
			if (path === '/v1/stream') {
				if (sockets.size >= MAX_SESSIONS) {
					throw new ApiError(503, 'too_many_streams', 'Too many open streams, try again later');
				}
				const data: Session = {
					id: nextSessionId++,
					src: null,
					tgt: null,
					chunkWords: DEFAULT_CHUNK_WORDS,
					words: [],
					history: [],
					queue: [],
					queuedWords: 0,
					busy: false,
					seq: 0,
					epoch: 0,
					chunks: 0,
					latencyMs: 0,
					openedAt: Date.now(),
					client
				};
				if (server.upgrade(req, { data })) return undefined;
				throw new ApiError(426, 'websocket_required', 'Connect with a WebSocket client');
			}
			if (path === '/v1/chunk' && req.method === 'POST') return await chunkEndpoint(req);
			if (path === '/v1/status' && req.method === 'GET') return json(200, status());
			if (path === '/v1/warmup' && req.method === 'POST') {
				gpu.ready(STREAM_WAIT_S).catch(() => {});
				return json(202, status());
			}
			throw new ApiError(404, 'not_found', 'See https://tekstiks.ee/translate/v1/ for the API');
		} catch (err) {
			return errorResponse(err);
		}
	},
	websocket: {
		maxPayloadLength: 64 * 1024,
		idleTimeout: 120,
		sendPings: true,
		open(ws) {
			sockets.add(ws);
			log(`session ${ws.data.id} opened by ${ws.data.client} (${sockets.size} open)`);
		},
		message(ws, raw) {
			handleMessage(ws, raw);
		},
		close(ws) {
			sockets.delete(ws);
			const s = ws.data;
			const mean = s.chunks ? Math.round(s.latencyMs / s.chunks) : 0;
			const mins = ((Date.now() - s.openedAt) / 60_000).toFixed(1);
			log(
				`session ${s.id} closed after ${mins} min: ${s.src ?? '-'}->${s.tgt ?? '-'}, ` +
					`${s.chunks} chunks, mean ${mean} ms`
			);
		}
	}
});

log(`simul-mt listening on ${server.hostname}:${server.port}, idle release after ${IDLE_S} s`);
await gpu.init();
