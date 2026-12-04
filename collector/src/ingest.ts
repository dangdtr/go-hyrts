// POST /v1/events: NDJSON lines of hyrts events (schema v1).

export const MAX_BODY = 1 << 20; // bytes
export const MAX_LINES = 500; // hyrts pushes at most this many per request
const DAY = 86_400_000;

export interface Token {
	name: string;
	projects: string[];
}

async function sha256hex(s: string): Promise<string> {
	const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// authenticate looks a bearer token up by its SHA-256. Comparing digests
// through an indexed lookup leaks nothing useful about the token by timing.
export async function authenticate(req: Request, db: D1Database): Promise<Token | null> {
	const m = /^Bearer ([A-Za-z0-9_\-.]{20,200})$/.exec(req.headers.get("Authorization") ?? "");
	if (!m) return null;
	const row = await db
		.prepare("SELECT name, projects FROM tokens WHERE hash = ?1 AND revoked IS NULL")
		.bind(await sha256hex(m[1]))
		.first<{ name: string; projects: string }>();
	if (!row) return null;
	return { name: row.name, projects: row.projects.split(",").map((p) => p.trim()).filter(Boolean) };
}

export function projectAllowed(t: Token, project: string): boolean {
	return t.projects.some((p) => p === "*" || p === project || (p.endsWith("*") && project.startsWith(p.slice(0, -1))));
}

// readBody reads at most MAX_BODY bytes, whatever Content-Length says.
async function readBody(req: Request): Promise<string | null> {
	const len = Number(req.headers.get("Content-Length") ?? "0");
	if (len > MAX_BODY) return null;
	if (!req.body) return "";
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_BODY) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const buf = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		buf.set(c, off);
		off += c.byteLength;
	}
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf);
}

type Row = Record<string, string | number | null>;

const KINDS = new Set(["run", "collect", "collect-update", "verify"]);
const SOURCES = new Set(["ci", "local"]);
const ALL_KINDS = new Set(["go_version", "build_tags", "go_mod", "vendor"]);
// Printable text without control characters.
const TEXT = /^[^\u0000-\u001f\u007f]*$/;

class Invalid extends Error {}

function str(o: Record<string, unknown>, k: string, max: number, required = false): string | null {
	const v = o[k];
	if (v === undefined || v === null || v === "") {
		if (required) throw new Invalid(`${k} is required`);
		return null;
	}
	if (typeof v !== "string" || v.length > max || !TEXT.test(v)) throw new Invalid(`${k} must be text of at most ${max} characters`);
	return v;
}

function int(o: Record<string, unknown>, k: string, min = 0, max = 10_000_000): number {
	const v = o[k] ?? 0;
	if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Invalid(`${k} must be an integer in [${min}, ${max}]`);
	return v;
}

function num(o: Record<string, unknown>, k: string): number {
	const v = o[k] ?? 0;
	if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1e8) throw new Invalid(`${k} must be a number in [0, 1e8]`);
	return v;
}

// validate turns one decoded event into a row of the events table.
export function validate(o: unknown, token: Token, now: number): Row {
	if (typeof o !== "object" || o === null || Array.isArray(o)) throw new Invalid("not an object");
	const e = o as Record<string, unknown>;
	if (e.v !== 1) throw new Invalid("unsupported schema version");
	const id = str(e, "id", 32, true)!;
	if (!/^[0-9a-f]{32}$/.test(id)) throw new Invalid("id must be 32 hex digits");
	const time = typeof e.time === "string" ? Date.parse(e.time) : NaN;
	if (!Number.isFinite(time) || time < now - 400 * DAY || time > now + DAY) throw new Invalid("time missing or out of range");
	const kind = str(e, "kind", 20, true)!;
	if (!KINDS.has(kind)) throw new Invalid("unknown kind");
	const source = str(e, "source", 10, true)!;
	if (!SOURCES.has(source)) throw new Invalid("unknown source");
	const project = str(e, "project", 200, true)!;
	if (!projectAllowed(token, project)) throw new Invalid("project not allowed for this token");
	let allKind = str(e, "all_kind", 20);
	if (allKind !== null && !ALL_KINDS.has(allKind)) allKind = "other";
	if (e.all !== undefined && typeof e.all !== "boolean") throw new Invalid("all must be a boolean");
	return {
		id, time, project, kind, source, token: token.name, received: now,
		repo: str(e, "repo", 200),
		branch: str(e, "branch", 200),
		default_branch: str(e, "default_branch", 200),
		commit_sha: str(e, "commit", 64),
		host: str(e, "host", 100),
		hyrts: str(e, "hyrts", 50),
		go: str(e, "go", 50),
		tests_total: int(e, "tests_total"),
		tests_selected: int(e, "tests_selected"),
		packages: int(e, "packages"),
		changed_files: int(e, "changed_files"),
		unused_files: int(e, "unused_files"),
		all_run: e.all === true ? 1 : 0,
		all_kind: allKind,
		all_reason: str(e, "all_reason", 500),
		db_age_sec: num(e, "db_age_sec"),
		est_full_sec: num(e, "est_full_sec"),
		est_selected_sec: num(e, "est_selected_sec"),
		select_sec: num(e, "select_sec"),
		test_sec: num(e, "test_sec"),
		update_sec: num(e, "update_sec"),
		wall_sec: num(e, "wall_sec"),
		exit_code: int(e, "exit", 0, 255),
		pass: int(e, "pass"),
		fail: int(e, "fail"),
		skip: int(e, "skip"),
		missed: int(e, "missed"),
		outcome_changed: int(e, "outcome_changed"),
	};
}

const COLUMNS = [
	"id", "time", "received", "token", "kind", "project", "repo", "branch", "default_branch", "commit_sha",
	"source", "host", "hyrts", "go", "tests_total", "tests_selected", "packages", "changed_files", "unused_files",
	"all_run", "all_kind", "all_reason", "db_age_sec", "est_full_sec", "est_selected_sec", "select_sec", "test_sec",
	"update_sec", "wall_sec", "exit_code", "pass", "fail", "skip", "missed", "outcome_changed",
];

// One statement for the whole batch: the rows travel as a single JSON
// parameter and json_each expands them, so a push costs one D1 query.
const INSERT = `INSERT OR IGNORE INTO events (${COLUMNS.join(", ")})
SELECT ${COLUMNS.map((c) => `json_extract(value, '$.${c}')`).join(", ")} FROM json_each(?1)`;

export interface IngestResult {
	received: number;
	stored: number; // new rows; the rest were already stored (a retried push)
	rejected: { line: number; error: string }[];
}

// ingest stores the valid lines and reports the others. It answers 200 even
// when some lines are rejected: they would be rejected again on every retry,
// so the client should move past them.
export async function ingest(req: Request, db: D1Database, token: Token, now = Date.now()): Promise<Response> {
	const body = await readBody(req).catch(() => undefined);
	if (body === null) return problem(413, `body larger than ${MAX_BODY} bytes`);
	if (body === undefined) return problem(400, "body is not valid UTF-8");
	const lines = body.split("\n");
	const rows: Row[] = [];
	const res: IngestResult = { received: 0, stored: 0, rejected: [] };
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (!line) continue;
		if (++res.received > MAX_LINES) return problem(413, `more than ${MAX_LINES} events`);
		try {
			rows.push(validate(JSON.parse(line), token, now));
		} catch (err) {
			res.rejected.push({ line: i + 1, error: err instanceof Invalid ? err.message : "not JSON" });
		}
	}
	if (rows.length > 0) {
		const r = await db.prepare(INSERT).bind(JSON.stringify(rows)).run();
		res.stored = r.meta.changes ?? 0;
	}
	if (res.rejected.length > 0) {
		console.warn(JSON.stringify({ msg: "events rejected", token: token.name, rejected: res.rejected.slice(0, 10) }));
	}
	return Response.json(res);
}

export function problem(status: number, detail: string): Response {
	return Response.json({ status, detail }, { status, headers: { "Content-Type": "application/problem+json" } });
}
