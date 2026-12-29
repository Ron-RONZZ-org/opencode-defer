// Transport tests: command assembly (local, ssh, sudo) and error handling against a fake broker.
import assert from "node:assert/strict"
import { chmodSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { Broker, BrokerError, shellQuote } from "../src/broker.js"

const here = dirname(fileURLToPath(import.meta.url))
const fakeBroker = join(here, "fixtures", "fake-broker.mjs")
chmodSync(fakeBroker, 0o755)

function localBroker(extra = {}) {
	return new Broker({ runner: fakeBroker, timeoutMs: 5000, ...extra })
}

test("shellQuote wraps a word in single quotes, escaping embedded quotes", () => {
	assert.equal(shellQuote("plain"), "'plain'")
	assert.equal(shellQuote("it's"), `'it'\\''s'`)
})

test("buildCommand: local runner, and sudo -n when asked", () => {
	const local = new Broker({ runner: "/usr/local/sbin/deferred-run" })
	assert.deepEqual(local.buildCommand(["list"]), {
		file: "/usr/local/sbin/deferred-run",
		argv: ["--json", "list"],
	})
	const sudo = new Broker({ runner: "/usr/local/sbin/deferred-run", sudo: true })
	assert.deepEqual(sudo.buildCommand(["list"]), {
		file: "sudo",
		argv: ["-n", "/usr/local/sbin/deferred-run", "--json", "list"],
	})
})

test("buildCommand: remote goes through ssh with a quoted remote command", () => {
	const remote = new Broker({ host: "ubuntu@server", runner: "/usr/local/sbin/deferred-run", sudo: true, connectTimeout: 7 })
	const { file, argv } = remote.buildCommand(["show", "my-job"])
	assert.equal(file, "ssh")
	assert.ok(argv.includes("BatchMode=yes"))
	assert.ok(argv.includes("ConnectTimeout=7"))
	assert.equal(argv[argv.length - 2], "ubuntu@server")
	assert.equal(
		argv[argv.length - 1],
		"'sudo' '-n' '/usr/local/sbin/deferred-run' '--json' 'show' 'my-job'",
	)
	const plain = new Broker({ host: "server", runner: "deferred-run" })
	assert.equal(plain.buildCommand(["list"]).argv.at(-1), "'deferred-run' '--json' 'list'")
})

test("call() resolves with the broker's JSON", async () => {
	const broker = localBroker()
	const added = await broker.call(["add", "--spec-stdin"], JSON.stringify({ name: "demo", argv: ["true"] }))
	assert.equal(added.name, "demo")
	assert.equal(added.state, "pending")
	const listed = await broker.call(["list"], "")
	assert.equal(listed.jobs[0].name, "demo")
	// a busy gate answers exit 1 with a JSON verdict: that is a result, not an error
	const gate = await broker.call(["check"], "")
	assert.equal(gate.state, "busy")
})

test('call() raises on {"error": ...}, non-JSON output, a missing runner and a timeout', async () => {
	const previous = process.env.FAKE_BROKER_MODE
	try {
		process.env.FAKE_BROKER_MODE = "error"
		await assert.rejects(localBroker().call(["list"], ""), /simulated broker failure/)
		process.env.FAKE_BROKER_MODE = "text"
		await assert.rejects(localBroker().call(["list"], ""), /returned no JSON/)
	} finally {
		if (previous === undefined) delete process.env.FAKE_BROKER_MODE
		else process.env.FAKE_BROKER_MODE = previous
	}
	const missing = new Broker({ runner: "/nonexistent/deferred-run", timeoutMs: 2000 })
	await assert.rejects(missing.call(["list"], ""), BrokerError)
	process.env.FAKE_BROKER_MODE = "hang"
	try {
		const slow = new Broker({ runner: fakeBroker, timeoutMs: 300 })
		await assert.rejects(slow.call(["list"], ""), /did not answer within 300 ms/)
	} finally {
		delete process.env.FAKE_BROKER_MODE
	}
})

test("call() rejects when the signal is aborted", async () => {
	const controller = new AbortController()
	controller.abort()
	await assert.rejects(localBroker().call(["list"], "", controller.signal), /aborted/)
})
