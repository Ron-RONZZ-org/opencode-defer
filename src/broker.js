// Adapter to the host-side deferred-run broker: local spawn, or ssh into the host that owns
// the queue. The broker always answers with one JSON object on stdout (it is called with
// --json); a non-JSON answer, a non-zero ssh exit, a timeout or a {"error": ...} reply is
// raised, never swallowed.

import { spawn } from "node:child_process"

export class BrokerError extends Error {}

const MAX_STDOUT = 4 * 1024 * 1024
const MAX_STDERR = 16 * 1024

/** POSIX single-quote quoting for the remote shell string. */
export function shellQuote(word) {
	return `'${String(word).replaceAll("'", `'\\''`)}'`
}

export class Broker {
	/**
	 * @param {object} options
	 * @param {string|null} [options.host]   null = run the broker locally; else "machine" or "user@machine" over ssh
	 * @param {string} [options.runner]       deferred-run on the broker side (path or PATH name)
	 * @param {boolean} [options.sudo]        prefix the remote command with `sudo -n`
	 * @param {number} [options.connectTimeout]  ssh ConnectTimeout, seconds
	 * @param {number} [options.timeoutMs]    hard limit for one broker call
	 */
	constructor(options = {}) {
		this.host = options.host || null
		this.runner = options.runner || "deferred-run"
		this.sudo = options.sudo === true
		this.connectTimeout = Number(options.connectTimeout ?? 10)
		this.timeoutMs = Number(options.timeoutMs ?? 30000)
	}

	/** {file, argv} for `deferred-run --json ...args`. */
	buildCommand(args) {
		const words = [this.runner, "--json", ...args.map(String)]
		const full = this.sudo ? ["sudo", "-n", ...words] : words
		if (!this.host) return { file: full[0], argv: full.slice(1) }
		const remote = full.map(shellQuote).join(" ")
		const ssh = [
			"-o", "BatchMode=yes",
			"-o", `ConnectTimeout=${this.connectTimeout}`,
			"-o", "StrictHostKeyChecking=accept-new",
		]
		return { file: "ssh", argv: [...ssh, this.host, remote] }
	}

	/**
	 * Call one broker verb. Resolves with the parsed JSON object the broker printed.
	 * Throws BrokerError on spawn failure, timeout, abort, non-JSON output or {"error": ...}.
	 * `timeoutMs` overrides this.timeoutMs for one call (e.g. `run`, which waits for the job).
	 */
	call(args, stdin = "", signal, timeoutMs = this.timeoutMs) {
		const { file, argv } = this.buildCommand(args)
		return new Promise((resolve, reject) => {
			let settled = false
			let stdout = ""
			let stderr = ""
			let child
			let timer
			const cleanup = () => {
				clearTimeout(timer)
				if (signal) signal.removeEventListener("abort", onAbort)
			}
			const finish = (error, value) => {
				if (settled) return
				settled = true
				cleanup()
				if (error) reject(error)
				else resolve(value)
			}
			const onAbort = () => {
				try {
					child?.kill("SIGTERM")
				} catch {
					// already gone
				}
				finish(new BrokerError("deferred-run call aborted"))
			}
			if (signal?.aborted) {
				reject(new BrokerError("deferred-run call aborted"))
				return
			}
			try {
				child = spawn(file, argv, { stdio: ["pipe", "pipe", "pipe"] })
			} catch (error) {
				reject(new BrokerError(`cannot run ${file}: ${error.message}`))
				return
			}
			timer = setTimeout(() => {
				try {
					child.kill("SIGKILL")
				} catch {
					// already gone
				}
				finish(new BrokerError(`${file} did not answer within ${timeoutMs} ms`))
			}, timeoutMs)
			if (timer.unref) timer.unref()
			signal?.addEventListener("abort", onAbort, { once: true })
			child.stdout.on("data", (chunk) => {
				stdout += chunk
				if (stdout.length > MAX_STDOUT) {
					child.kill("SIGKILL")
					finish(new BrokerError("deferred-run output exceeded the 4 MiB limit"))
				}
			})
			child.stderr.on("data", (chunk) => {
				stderr = (stderr + chunk).slice(-MAX_STDERR)
			})
			child.on("error", (error) => finish(new BrokerError(`cannot run ${file}: ${error.message}`)))
			child.on("close", (code) => {
				let json
				try {
					json = JSON.parse(stdout)
				} catch {
					const detail = (stderr || stdout).trim().slice(0, 500)
					finish(new BrokerError(`deferred-run returned no JSON (exit ${code})${detail ? `: ${detail}` : ""}`))
					return
				}
				if (json && typeof json === "object" && typeof json.error === "string") {
					finish(new BrokerError(json.error))
					return
				}
				finish(null, json)
			})
			try {
				if (stdin) child.stdin.write(stdin)
				child.stdin.end()
			} catch {
				// the child may have exited before reading stdin; its close event reports why
			}
		})
	}
}
