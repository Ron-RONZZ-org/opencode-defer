// Spec validation for the defer tools: turns the tool input into the JSON spec the host-side
// broker (deferred-run) consumes. Pure functions, no opencode imports, so they can be unit-tested.

export class SpecError extends Error {}

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 }
const DURATION_RE = /^\s*(?:\d+(?:\.\d+)?\s*[smhd]\s*)+$/i
const DURATION_PART_RE = /(\d+(?:\.\d+)?)\s*([smhd])/gi
const USER_RE = /^[a-z_][a-z0-9_-]*$/

export function checkName(name) {
	if (typeof name !== "string" || !NAME_RE.test(name)) {
		throw new SpecError(`name must match ${NAME_RE.source} (lowercase letters, digits, dashes; max 40), got ${JSON.stringify(name)}`)
	}
	return name
}

/** Duration → seconds. Accepts a number or a string like "30m", "2h", "1d", "1h30m". */
export function parseDuration(value, field, { allowZero = false } = {}) {
	let seconds
	if (typeof value === "number" && Number.isFinite(value)) {
		seconds = value
	} else if (typeof value === "string") {
		const text = value.trim()
		if (!text) throw new SpecError(`${field} is empty`)
		if (DURATION_RE.test(text)) {
			seconds = 0
			for (const [, amount, unit] of text.matchAll(DURATION_PART_RE)) {
				seconds += Number(amount) * UNIT_SECONDS[unit.toLowerCase()]
			}
		} else if (/^\d+(?:\.\d+)?$/.test(text)) {
			seconds = Number(text)
		} else {
			throw new SpecError(`${field} must be a duration (e.g. "30m", "2h", "1d", or seconds), got ${JSON.stringify(value)}`)
		}
	} else {
		throw new SpecError(`${field} must be a duration, got ${JSON.stringify(value)}`)
	}
	if (!Number.isFinite(seconds) || seconds < 0 || (seconds === 0 && !allowZero)) {
		throw new SpecError(`${field} must be positive (got ${JSON.stringify(value)})`)
	}
	return seconds
}

/**
 * not_before → epoch seconds, or null for "now". Accepts a duration ("30m" → now + 30 min),
 * a UTC clock time ("02:00" → the next occurrence), an ISO 8601 instant, or an epoch number.
 */
export function parseNotBefore(value, nowMs) {
	if (value === undefined || value === null || value === "") return null
	if (typeof value === "number" && Number.isFinite(value)) return value
	if (typeof value !== "string") throw new SpecError(`not_before must be a time, got ${JSON.stringify(value)}`)
	const text = value.trim()
	if (DURATION_RE.test(text) || /^\d+(?:\.\d+)?$/.test(text)) {
		return Math.round((nowMs + parseDuration(text, "not_before", { allowZero: true }) * 1000) / 1000)
	}
	const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text)
	if (clock) {
		const moment = new Date(nowMs)
		moment.setUTCHours(Number(clock[1]), Number(clock[2]), 0, 0)
		if (moment.getTime() <= nowMs) moment.setUTCDate(moment.getUTCDate() + 1)
		return Math.round(moment.getTime() / 1000)
	}
	const parsed = Date.parse(text)
	if (Number.isNaN(parsed)) {
		throw new SpecError(`not_before must be a duration, "HH:MM" (UTC), or ISO 8601 (got ${JSON.stringify(value)})`)
	}
	return Math.round(parsed / 1000)
}

function optionalPositive(value, field) {
	if (value === undefined || value === null) return null
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new SpecError(`${field} must be a positive number of seconds, got ${JSON.stringify(value)}`)
	}
	return Math.round(value)
}

/**
 * Tool input → the broker spec:
 * {name, argv, gate, not_before (epoch s | null), expires (s), timeout (s), cwd, user,
 *  quiet, quiet_attached, live_window, ends_session, replace}
 */
export function normaliseSpec(input, { now = Date.now() } = {}) {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new SpecError("input must be an object")
	}
	const name = checkName(input.name)
	const argv = input.argv
	if (!Array.isArray(argv) || argv.length === 0 || !argv.every((part) => typeof part === "string" && part.length > 0 && !part.includes("\0"))) {
		throw new SpecError("argv must be a non-empty array of non-empty strings (the command and its arguments)")
	}
	const gate = input.gate ?? "idle"
	if (gate !== "idle" && gate !== "none") throw new SpecError(`gate must be "idle" or "none" (got ${JSON.stringify(gate)})`)
	const timeout = parseDuration(input.timeout ?? "10m", "timeout")
	const expires = parseDuration(input.expires ?? "24h", "expires")
	const notBefore = parseNotBefore(input.not_before, now)
	const endsSession = input.ends_session === true
	const replace = input.replace === true
	if (input.ends_session !== undefined && typeof input.ends_session !== "boolean") {
		throw new SpecError("ends_session must be a boolean")
	}
	if (input.replace !== undefined && typeof input.replace !== "boolean") {
		throw new SpecError("replace must be a boolean")
	}
	const cwd = input.cwd ?? null
	if (cwd !== null && (typeof cwd !== "string" || !cwd.startsWith("/"))) {
		throw new SpecError(`cwd must be an absolute path (got ${JSON.stringify(cwd)})`)
	}
	const user = input.user ?? null
	if (user !== null && (typeof user !== "string" || !USER_RE.test(user))) {
		throw new SpecError(`user must be a POSIX user name (got ${JSON.stringify(user)})`)
	}
	return {
		name,
		argv: [...argv],
		gate,
		not_before: notBefore,
		expires,
		timeout,
		cwd,
		user,
		quiet: optionalPositive(input.quiet, "quiet"),
		quiet_attached: optionalPositive(input.quiet_attached, "quiet_attached"),
		live_window: optionalPositive(input.live_window, "live_window"),
		ends_session: endsSession,
		replace,
	}
}

/** Parse the argument string of the /defer command: `word rest of line`. */
export function splitCommand(text) {
	const trimmed = String(text ?? "").trim()
	const space = trimmed.search(/\s/)
	if (space === -1) return { verb: trimmed.toLowerCase(), rest: "" }
	return { verb: trimmed.slice(0, space).toLowerCase(), rest: trimmed.slice(space + 1).trim() }
}

/** `/defer add NAME -- argv...` → {name, argv} or throws SpecError. */
export function parseDeferAdd(rest) {
	const match = /^(\S+)\s+--\s+(.+)$/s.exec(rest.trim())
	if (!match) throw new SpecError("usage: /defer add NAME -- COMMAND [ARGS...]")
	const name = checkName(match[1])
	const argv = splitWords(match[2])
	if (argv.length === 0) throw new SpecError("usage: /defer add NAME -- COMMAND [ARGS...]")
	return { name, argv }
}

/** Split a command line into words honouring single and double quotes and backslash escapes. */
export function splitWords(line) {
	const words = []
	let current = ""
	let quote = null
	let open = false
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i]
		if (quote) {
			if (ch === quote) quote = null
			else if (ch === "\\" && quote === '"' && i + 1 < line.length) {
				i += 1
				current += line[i]
			} else current += ch
			continue
		}
		if (ch === "'" || ch === '"') {
			quote = ch
			open = true
			continue
		}
		if (ch === "\\" && i + 1 < line.length) {
			i += 1
			current += line[i]
			open = true
			continue
		}
		if (/\s/.test(ch)) {
			if (open || current.length > 0) {
				words.push(current)
				current = ""
				open = false
			}
			continue
		}
		current += ch
		open = true
	}
	if (quote) throw new SpecError(`unterminated ${quote} quote`)
	if (open || current.length > 0) words.push(current)
	return words
}
