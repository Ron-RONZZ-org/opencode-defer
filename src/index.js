// opencode-defer — defer host commands until the opencode agent is idle.
//
// Registers the `defer` Code Mode namespace (add, list, show, check, cancel, run) backed by the
// host-side deferred-run broker, a per-session <context key="defer"> instruction so the rule is
// present without editing AGENTS.md, and the /defer chat command.
//
// Options (opencode.jsonc plugins entry): { host, runner, sudo, connectTimeout, timeoutMs,
// instructions } — see README.

import { Plugin } from "@opencode/plugin"
import { Broker } from "./broker.js"
import { SpecError, normaliseSpec, parseDeferAdd, splitCommand } from "./spec.js"

const NAMESPACE = "defer"
const INSTRUCTION_KEY = "defer"
const RUN_TIMEOUT_MS = 20 * 60 * 1000

const NAMESPACE_DESCRIPTION =
	"Deferred host execution: schedule a command (argv, run on the opencode host) to run about two " +
	"minutes after the opencode agent goes idle — for host actions that end this session (recreating " +
	"or restarting the opencode container, restarting services, host maintenance). " +
	"add, list, show, check, cancel, run."

const INSTRUCTION = [
	"Host actions that end or interrupt this opencode session — recreating or restarting the opencode",
	"container, restarting host services, host maintenance — are scheduled, not run inside a turn:",
	'tools.defer.add({name, argv, gate:"idle", ends_session:true}) queues the command on the host; it runs',
	"about 2 minutes after the last turn goes idle (deferred-run timer, 2 min poll). Then tell the user",
	"it is scheduled. Inspect with tools.defer.list / tools.defer.show, gate with tools.defer.check,",
	"cancel with tools.defer.cancel. In chat, /defer lists jobs (also check, show, cancel, run, add).",
].join(" ")

function log(level, message) {
	const line = `[defer] ${message}`
	if (level === "error") console.error(line)
	else if (level === "warn") console.warn(line)
	else console.log(line)
}

function describeGate(verdict) {
	if (!verdict || typeof verdict !== "object") return String(verdict)
	if (verdict.state === "unknown") return `gate unknown: ${verdict.error ?? "no reason given"}`
	if (verdict.mode === "api" || verdict.active_source === "api") {
		const jobs = verdict.jobs_source === "disabled" ? "disabled" : (verdict.active_jobs ?? "?")
		return (
			`gate ${verdict.state}: active sessions=${verdict.active_sessions ?? "?"} ` +
			`active jobs=${jobs} quiet=${verdict.quiet_s ?? "?"}s ` +
			`(needs ${verdict.quiet_needed_s ?? "?"}s) clients=${verdict.clients ?? "?"}`
		)
	}
	return (
		`gate ${verdict.state}: live turns=${verdict.live_turns ?? "?"} stalled=${verdict.stalled ?? "?"} ` +
		`quiet=${verdict.quiet_s ?? "?"}s (needs ${verdict.quiet_needed_s ?? "?"}s) clients=${verdict.clients ?? "?"}`
	)
}

function formatJob(job) {
	const parts = [`${job.name}: ${job.state}`]
	if (job.gate) parts.push(`gate=${job.gate}`)
	if (job.not_before) parts.push(`not_before=${job.not_before}`)
	if (job.ends_session) parts.push("ends session")
	if (job.result?.exit_code !== undefined && job.result?.exit_code !== null) parts.push(`exit=${job.result.exit_code}`)
	if (job.last_gate?.state) parts.push(`last gate=${job.last_gate.state}`)
	return parts.join(" ")
}

function formatJobs(result) {
	const jobs = Array.isArray(result?.jobs) ? result.jobs : []
	if (jobs.length === 0) return "defer: no jobs"
	return jobs.map(formatJob).join("\n")
}

function formatShow(result) {
	const job = result?.job ?? {}
	const lines = [formatJob(job)]
	if (Array.isArray(job.argv)) lines.push(`  argv: ${JSON.stringify(job.argv)}`)
	if (result?.log) lines.push("  log:", ...String(result.log).split("\n").map((line) => `    ${line}`))
	return lines.join("\n")
}

function assertPermission(ctx, context, action, resources, save, metadata) {
	if (typeof ctx.permission?.assert !== "function") return Promise.resolve()
	const input = {
		sessionID: context.sessionID,
		action,
		resources,
		save,
		metadata,
	}
	if (context.agent) input.agent = context.agent
	if (context.messageID && context.id) {
		input.source = { type: "tool", messageID: context.messageID, id: String(context.id) }
	}
	return ctx.permission.assert(input)
}

export default Plugin.define({
	id: "ronzz.defer",
	async setup(ctx) {
		const options = ctx.options ?? {}
		const broker = new Broker({
			host: options.host ?? null,
			runner: options.runner ?? "deferred-run",
			sudo: options.sudo === true,
			connectTimeout: options.connectTimeout,
			timeoutMs: options.timeoutMs,
		})
		const withInstructions = options.instructions !== false

		const call = async (args, stdin, context, timeoutMs) => {
			try {
				return await broker.call(args, stdin, context?.signal, timeoutMs)
			} catch (error) {
				throw new Error(`${args[0]}: ${error?.message ?? error}`)
			}
		}

		let toolRegistration
		try {
			toolRegistration = await ctx.tool.transform((editor) => {
				editor.namespace({ name: NAMESPACE, description: NAMESPACE_DESCRIPTION })
				editor.add({
					name: "check",
					description:
						"Report whether the opencode agent is idle right now (the gate deferred jobs wait for): " +
						"{state: 'idle'|'busy'|'unknown', mode: 'api'|'db', active_sessions, active_jobs, " +
						"active_source, jobs_source, quiet_s, quiet_needed_s, clients; legacy DB mode also has " +
						"live_turns and stalled}. Use it to explain why a deferred job is still pending.",
					input: { type: "object", properties: {}, additionalProperties: false },
					options: { namespace: NAMESPACE, codemode: true },
					execute: async (_input, context) => {
						const verdict = await call(["check"], "", context)
						return { content: JSON.stringify(verdict) }
					},
				})
				editor.add({
					name: "add",
					description:
						"Schedule a host command to run when the opencode agent is idle (delayed execution, " +
						"about 2 minutes after the last turn). Use for host actions that would end this session " +
						"(restarting/recreating the opencode container, restarting services). argv is the command " +
						"and its arguments (no shell). gate 'idle' (default) waits for the idle gate, 'none' only " +
						"waits for not_before. Asks the user for approval (permission defer.add).",
					input: {
						type: "object",
						properties: {
							name: { type: "string", description: "Job name: lowercase letters, digits, dashes (max 40)" },
							argv: {
								type: "array",
								items: { type: "string" },
								description: "The command and its arguments, e.g. [\"/usr/local/sbin/restart-opencode\"]",
							},
							gate: { type: "string", enum: ["idle", "none"], description: "Default idle (wait for the agent to be idle)" },
							not_before: {
								type: "string",
								description: "Earliest run: duration (\"30m\"), UTC clock (\"02:00\"), or ISO 8601; omit for now",
							},
							expires: { type: "string", description: "Drop the job if it could not run within this (default 24h)" },
							timeout: { type: "string", description: "Kill the command after this (default 10m)" },
							cwd: { type: "string", description: "Working directory on the host (absolute)" },
							user: { type: "string", description: "Run as this user (default: the runner's user)" },
							quiet: { type: "number", description: "Quiet seconds needed when no client is connected (default 120)" },
							quiet_attached: { type: "number", description: "Quiet seconds needed while a client is connected (default 1800)" },
							live_window: { type: "number", description: "Seconds a busy session's message counts as a live turn (default 600)" },
							ends_session: { type: "boolean", description: "Set when the command ends or interrupts this session" },
							replace: { type: "boolean", description: "Replace an existing job of the same name" },
						},
						required: ["name", "argv"],
						additionalProperties: false,
					},
					options: { namespace: NAMESPACE, codemode: true },
					execute: async (input, context) => {
						let spec
						try {
							spec = normaliseSpec(input)
						} catch (error) {
							if (error instanceof SpecError) throw new Error(`add: ${error.message}`)
							throw error
						}
						await assertPermission(ctx, context, "defer.add", [spec.name], [spec.name], {
							argv: spec.argv,
							gate: spec.gate,
							not_before: spec.not_before,
							ends_session: spec.ends_session,
						})
						const result = await call(["add", "--spec-stdin"], JSON.stringify(spec), context)
						return { content: JSON.stringify(result) }
					},
				})
				editor.add({
					name: "list",
					description: "List deferred host jobs and their states (pending, running, done, failed, expired, cancelled).",
					input: { type: "object", properties: {}, additionalProperties: false },
					options: { namespace: NAMESPACE, codemode: true },
					execute: async (_input, context) => {
						const result = await call(["list"], "", context)
						return { content: JSON.stringify(result) }
					},
				})
				editor.add({
					name: "show",
					description: "Show one deferred job: definition, result, and the tail of its output log.",
					input: {
						type: "object",
						properties: {
							name: { type: "string" },
							lines: { type: "number", description: "How many log lines (default 40)" },
						},
						required: ["name"],
						additionalProperties: false,
					},
					options: { namespace: NAMESPACE, codemode: true },
					execute: async (input, context) => {
						const name = String(input?.name ?? "").trim()
						if (!name) throw new Error("show: name is required")
						const lines = Number.isFinite(input?.lines) ? Math.max(0, Math.trunc(input.lines)) : 40
						const result = await call(["show", name, "--lines", String(lines)], "", context)
						return { content: JSON.stringify(result) }
					},
				})
				editor.add({
					name: "cancel",
					description: "Cancel a pending deferred host job (a running or finished job cannot be cancelled).",
					input: {
						type: "object",
						properties: { name: { type: "string" } },
						required: ["name"],
						additionalProperties: false,
					},
					options: { namespace: NAMESPACE, codemode: true },
					execute: async (input, context) => {
						const name = String(input?.name ?? "").trim()
						if (!name) throw new Error("cancel: name is required")
						const result = await call(["cancel", name], "", context)
						return { content: JSON.stringify(result) }
					},
				})
				editor.add({
					name: "run",
					description:
						"Run a pending deferred host job NOW, ignoring the idle gate. Blocks until it finishes. " +
						"Asks the user for approval every time (permission defer.run). May end this session.",
					input: {
						type: "object",
						properties: { name: { type: "string" } },
						required: ["name"],
						additionalProperties: false,
					},
					options: { namespace: NAMESPACE, codemode: true },
					execute: async (input, context) => {
						const name = String(input?.name ?? "").trim()
						if (!name) throw new Error("run: name is required")
						await assertPermission(ctx, context, "defer.run", [name], [], { forced: true })
						const result = await call(["run", name], "", context, RUN_TIMEOUT_MS)
						return { content: JSON.stringify(result) }
					},
				})
			})
		} catch (error) {
			log("error", `could not register the defer tools: ${error?.message ?? error}`)
		}

		// --- <context key="defer"> in every session (no AGENTS.md edit needed) -----------------
		const touched = new Set()
		const entryApi = ctx.session?.instructions?.entry
		const putEntry = async (sessionID) => {
			if (!entryApi || typeof entryApi.put !== "function") return
			try {
				await entryApi.put({ sessionID, key: INSTRUCTION_KEY, value: INSTRUCTION })
				touched.add(sessionID)
			} catch (error) {
				log("warn", `could not set the defer instruction entry on ${sessionID}: ${error?.message ?? error}`)
			}
		}
		const removeEntry = async (sessionID) => {
			if (!entryApi || typeof entryApi.remove !== "function") return
			try {
				await entryApi.remove({ sessionID, key: INSTRUCTION_KEY })
			} catch {
				// best effort on unload
			}
		}

		const controller = new AbortController()
		if (withInstructions) {
			try {
				const page = await ctx.session.list({ limit: 100 })
				for (const item of page?.data ?? []) if (item?.id) await putEntry(item.id)
			} catch (error) {
				log("warn", `could not list sessions for the defer instruction entry: ${error?.message ?? error}`)
			}
			if (typeof ctx.event?.subscribe === "function") {
				void (async () => {
					try {
						for await (const event of ctx.event.subscribe({ types: ["session.created"], signal: controller.signal })) {
							const sessionID = event?.data?.sessionID ?? event?.properties?.sessionID
							if (sessionID) await putEntry(sessionID)
						}
					} catch (error) {
						if (!controller.signal.aborted) {
							log("warn", `session.created subscription ended: ${error?.message ?? error}`)
						}
					}
				})()
			}
		}

		// --- /defer chat command ---------------------------------------------------------------
		const usage =
			"/defer list | check | show NAME | cancel NAME | run NAME | add NAME -- COMMAND [ARGS...]"
		let commandRegistration
		if (typeof ctx.command?.transform === "function") {
			try {
				commandRegistration = await ctx.command.transform((editor) => {
					editor.add({
						name: "defer",
						description: "Deferred host jobs: list, check, show NAME, cancel NAME, run NAME, add NAME -- argv...",
						execute: async ({ sessionID, prompt }) => {
							const reply = async (text) => {
								await ctx.session.synthetic({ sessionID, text, description: "defer" })
							}
							const { verb, rest } = splitCommand(prompt?.text ?? "")
							try {
								if (verb === "" || verb === "list") {
									await reply(formatJobs(await broker.call(["list"], "")))
									return
								}
								if (verb === "check") {
									await reply(describeGate(await broker.call(["check"], "")))
									return
								}
								if (verb === "show") {
									if (!rest) return await reply(`usage: ${usage}`)
									const result = await broker.call(["show", rest.split(/\s+/)[0], "--lines", "40"], "")
									await reply(formatShow(result))
									return
								}
								if (verb === "cancel") {
									if (!rest) return await reply(`usage: ${usage}`)
									const result = await broker.call(["cancel", rest.split(/\s+/)[0]], "")
									await reply(`cancelled ${result.name}`)
									return
								}
								if (verb === "run") {
									if (!rest) return await reply(`usage: ${usage}`)
									const target = rest.split(/\s+/)[0]
									await reply(`running ${target} now…`)
									const result = await broker.call(["run", target], "", undefined, RUN_TIMEOUT_MS)
									await reply(formatJob(result))
									return
								}
								if (verb === "add") {
									const { name, argv } = parseDeferAdd(rest)
									const spec = normaliseSpec({ name, argv, gate: "idle" })
									const result = await broker.call(["add", "--spec-stdin"], JSON.stringify(spec))
									await reply(`scheduled ${result.name} (runs when idle)\n${formatJob(result)}`)
									return
								}
								await reply(`unknown /defer argument '${verb}'\n${usage}`)
							} catch (error) {
								await reply(`defer: ${error?.message ?? error}`)
							}
						},
					})
				})
			} catch (error) {
				log("warn", `could not register the /defer command: ${error?.message ?? error}`)
			}
		}
		log("info", `defer tools registered (${broker.host ? `host ${broker.host}` : "local runner"})`)

		return () => {
			controller.abort()
			void toolRegistration?.dispose?.()
			void commandRegistration?.dispose?.()
			for (const sessionID of touched) void removeEntry(sessionID)
		}
	},
})
