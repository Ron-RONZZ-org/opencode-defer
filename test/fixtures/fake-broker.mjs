#!/usr/bin/env node
// Fake `deferred-run` for the plugin tests: answers `--json <verb> ...` the way the real broker
// does, so the plugin's transport can be tested without a host.
//
//   FAKE_BROKER_MODE=error  → prints {"error": "simulated broker failure"} and exits 1
//   FAKE_BROKER_MODE=text   → prints plain text (not JSON) and exits 1
//   FAKE_BROKER_MODE=hang   → never answers (for the timeout test)
//   FAKE_BROKER_MODE=echo   → (default) JSON answer describing the call
import { createInterface } from "node:readline"

const mode = process.env.FAKE_BROKER_MODE ?? "echo"
const args = process.argv.slice(2)

async function readStdin() {
	let text = ""
	const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
	for await (const line of rl) text += `${line}\n`
	return text
}

if (mode === "hang") {
	setInterval(() => {}, 1000)
} else if (mode === "error") {
	console.log(JSON.stringify({ error: "simulated broker failure" }))
	process.exit(1)
} else if (mode === "text") {
	console.log("not json at all")
	process.exit(1)
} else {
	const json = args[0] === "--json"
	const verb = json ? args[1] : args[0]
	const rest = (json ? args.slice(2) : args.slice(1)).map(String)
	if (!json) {
		console.log(`plain output for ${verb}`)
		process.exit(0)
	}
	const stdin = await readStdin()
	if (verb === "add") {
		const spec = JSON.parse(stdin)
		console.log(JSON.stringify({ ...spec, state: "pending", not_before: spec.not_before ?? null }))
	} else if (verb === "list") {
		console.log(JSON.stringify({ jobs: [{ name: "demo", state: "pending", gate: "idle" }] }))
	} else if (verb === "check") {
		console.log(JSON.stringify({ state: "busy", live_turns: 1, stalled: 0, quiet_s: 5, quiet_needed_s: 120, clients: 1 }))
		process.exit(1)
	} else if (verb === "show") {
		console.log(JSON.stringify({ job: { name: rest[0], state: "done", argv: ["echo", "hi"] }, log: "hi\n" }))
	} else if (verb === "cancel") {
		console.log(JSON.stringify({ name: rest[0], state: "cancelled" }))
	} else if (verb === "run") {
		console.log(JSON.stringify({ name: rest[0], state: "done", result: { exit_code: 0, forced: true } }))
	} else {
		console.log(JSON.stringify({ error: `unknown verb ${verb}` }))
		process.exit(1)
	}
}
