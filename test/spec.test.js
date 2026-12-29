// Unit tests for the spec validation and the /defer command parser (no opencode needed).
import assert from "node:assert/strict"
import { test } from "node:test"
import {
	SpecError,
	checkName,
	normaliseSpec,
	parseDeferAdd,
	parseDuration,
	parseNotBefore,
	splitCommand,
	splitWords,
} from "../src/spec.js"

test("names are lowercase slugs up to 40 characters", () => {
	assert.equal(checkName("veramiko-cutover"), "veramiko-cutover")
	assert.equal(checkName("a1"), "a1")
	for (const bad of ["", "Upper", "-lead", "has space", "x".repeat(41), "ü", 7, null]) {
		assert.throws(() => checkName(bad), SpecError, `expected ${JSON.stringify(bad)} to be rejected`)
	}
})

test("durations accept seconds and s/m/h/d strings", () => {
	assert.equal(parseDuration(30, "t"), 30)
	assert.equal(parseDuration("45s", "t"), 45)
	assert.equal(parseDuration("30m", "t"), 1800)
	assert.equal(parseDuration("2h", "t"), 7200)
	assert.equal(parseDuration("1d", "t"), 86400)
	assert.equal(parseDuration("1h30m", "t"), 5400)
	assert.equal(parseDuration("90", "t"), 90)
	assert.throws(() => parseDuration(0, "t"), SpecError)
	assert.throws(() => parseDuration("soon", "t"), SpecError)
	assert.throws(() => parseDuration(-5, "t"), SpecError)
})

test("not_before: durations are relative, ISO and epoch are absolute, HH:MM is the next UTC clock time", () => {
	const now = Date.UTC(2026, 11, 29, 10, 0, 0) // 2026-12-29T10:00:00Z
	assert.equal(parseNotBefore(undefined, now), null)
	assert.equal(parseNotBefore("30m", now), Math.round(now / 1000) + 1800)
	assert.equal(parseNotBefore("12:30", now), Math.round(Date.UTC(2026, 11, 29, 12, 30) / 1000))
	// a clock time already past rolls to tomorrow
	assert.equal(parseNotBefore("09:00", now), Math.round(Date.UTC(2026, 11, 30, 9, 0) / 1000))
	assert.equal(parseNotBefore("2026-12-30T03:00:00Z", now), Math.round(Date.UTC(2026, 11, 30, 3, 0) / 1000))
	assert.equal(parseNotBefore(1798600000, now), 1798600000)
	assert.throws(() => parseNotBefore("tomorrow-ish", now), SpecError)
})

test("normaliseSpec produces the broker spec with defaults", () => {
	const now = Date.UTC(2026, 11, 29, 10, 0, 0)
	const spec = normaliseSpec({ name: "restart-opencode", argv: ["/usr/local/sbin/restart-opencode", "--now"] }, { now })
	assert.deepEqual(spec, {
		name: "restart-opencode",
		argv: ["/usr/local/sbin/restart-opencode", "--now"],
		gate: "idle",
		not_before: null,
		expires: 86400,
		timeout: 600,
		cwd: null,
		user: null,
		quiet: null,
		quiet_attached: null,
		live_window: null,
		ends_session: false,
		replace: false,
	})
})

test("normaliseSpec honours every option and rejects nonsense", () => {
	const now = Date.UTC(2026, 11, 29, 10, 0, 0)
	const spec = normaliseSpec(
		{
			name: "j",
			argv: ["echo", "a b", "c;d"],
			gate: "none",
			not_before: "15m",
			expires: "2h",
			timeout: "3m",
			cwd: "/tmp",
			user: "root",
			quiet: 60,
			quiet_attached: 900,
			live_window: 300,
			ends_session: true,
			replace: true,
		},
		{ now },
	)
	assert.equal(spec.gate, "none")
	assert.equal(spec.not_before, Math.round(now / 1000) + 900)
	assert.equal(spec.expires, 7200)
	assert.equal(spec.timeout, 180)
	assert.equal(spec.cwd, "/tmp")
	assert.equal(spec.user, "root")
	assert.equal(spec.quiet, 60)
	assert.equal(spec.ends_session, true)
	assert.equal(spec.replace, true)
	// argv passes through untouched: no shell quoting, no splitting
	assert.deepEqual(spec.argv, ["echo", "a b", "c;d"])

	assert.throws(() => normaliseSpec({ name: "j", argv: [] }), SpecError)
	assert.throws(() => normaliseSpec({ name: "j", argv: [""] }), SpecError)
	assert.throws(() => normaliseSpec({ name: "j", argv: "echo hi" }), SpecError)
	assert.throws(() => normaliseSpec({ name: "j", argv: ["x"], gate: "later" }), SpecError)
	assert.throws(() => normaliseSpec({ name: "j", argv: ["x"], cwd: "relative" }), SpecError)
	assert.throws(() => normaliseSpec({ name: "j", argv: ["x"], user: "Root User" }), SpecError)
	assert.throws(() => normaliseSpec({ name: "j", argv: ["x"], ends_session: "yes" }), SpecError)
	assert.throws(() => normaliseSpec({ name: "j", argv: ["x"], quiet: -1 }), SpecError)
})

test("splitWords honours quotes and escapes", () => {
	assert.deepEqual(splitWords("echo hello"), ["echo", "hello"])
	assert.deepEqual(splitWords(`echo "two words" 'and more'`), ["echo", "two words", "and more"])
	assert.deepEqual(splitWords("echo a\\ b"), ["echo", "a b"])
	assert.deepEqual(splitWords(`echo "say \\"hi\\""`), ["echo", 'say "hi"'])
	assert.throws(() => splitWords(`echo "unterminated`), SpecError)
})

test("splitCommand and parseDeferAdd", () => {
	assert.deepEqual(splitCommand(""), { verb: "", rest: "" })
	assert.deepEqual(splitCommand("  LIST  "), { verb: "list", rest: "" })
	assert.deepEqual(splitCommand("cancel my-job"), { verb: "cancel", rest: "my-job" })
	assert.deepEqual(parseDeferAdd("backup -- /usr/bin/rsync -a '/src dir' /dst"), {
		name: "backup",
		argv: ["/usr/bin/rsync", "-a", "/src dir", "/dst"],
	})
	assert.throws(() => parseDeferAdd("backup /usr/bin/rsync"), SpecError)
	assert.throws(() => parseDeferAdd("Bad_Name -- /bin/true"), SpecError)
})
