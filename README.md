# opencode-defer

An [OpenCode](https://opencode.ai) V2 plugin that **defers host commands until the agent is
idle**. It is for host work that would end or interrupt the opencode session — recreating the
opencode container, restarting a service, host maintenance: instead of running it inside a
turn (and killing the session under itself), the agent *schedules* it and the command runs
about two minutes after the opencode agent has gone idle.

```
agent:  tools.defer.add({ name: "restart-opencode", argv: ["/usr/local/sbin/restart-opencode"],
                          gate: "idle", ends_session: true })
        → "scheduled; it will run when this session is idle"

host (deferred-run timer, every 2 min): gate idle → run the command → record exit code + log
```

Two halves, one repository:

| part | where it runs | what it is |
|---|---|---|
| **plugin** (`src/`) | inside the opencode server | Code Mode tools `defer.*`, a `<context key="defer">` instruction entry in every session, the `/defer` chat command |
| **broker** (`host/`) | on the host that owns the queue | `deferred-run` (queue + poller) and `opencode-gate` (the idle gate); plain `python3`, stdlib only |

## Install

### 1. Host side (the machine that runs opencode, or the host it runs on)

```sh
git clone https://forgejo.ronzz.org/ronzz-org/opencode-defer.git
cd opencode-defer/host
sudo ./install.sh            # /usr/local/sbin/{deferred-run,opencode-gate}, /etc/deferred-run.conf,
                             # systemd timer `deferred-run.timer` (every 2 min)
sudo ./install.sh --cron     # or a /etc/cron.d entry instead of systemd
./install.sh --daemon        # or no service manager: `deferred-run daemon --interval 120`
```

Check it:

```sh
deferred-run --json check          # the gate right now: {"state":"idle"|"busy", …}
systemctl list-timers deferred-run.timer
```

### 2. Plugin (in `opencode.jsonc` / `opencode.json`)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-defer",
    // or with options on a host where the broker runs elsewhere (opencode in a container):
    { "package": "opencode-defer",
      "options": { "host": "ronzz-linux-server-2", "sudo": true } }
  ]
}
```

Plugin options:

| option | default | meaning |
|---|---|---|
| `host` | `null` | `null` = run the broker locally; `"machine"` or `"user@machine"` = over `ssh -o BatchMode=yes` |
| `runner` | `"deferred-run"` | broker path or PATH name on the broker side |
| `sudo` | `false` | prefix the broker with `sudo -n` (remote host where it needs root) |
| `connectTimeout` | `10` | ssh ConnectTimeout, seconds |
| `timeoutMs` | `30000` | per-call limit (a forced `run` gets 20 min) |
| `instructions` | `true` | put the `<context key="defer">` entry into sessions |

## Tools (`tools.defer.*`, Code Mode namespace `defer`)

| tool | does |
|---|---|
| `defer.add({name, argv, …})` | schedule a host command; `argv` is an array (no shell). Options: `gate` (`"idle"` default / `"none"`), `not_before` (duration `"30m"`, UTC clock `"02:00"`, ISO 8601), `expires` (default `24h`), `timeout` (`10m`), `cwd`, `user`, `quiet` / `quiet_attached` / `live_window`, `ends_session`, `replace` |
| `defer.list()` | jobs and states: `pending`, `running`, `done`, `failed`, `expired`, `cancelled` |
| `defer.show({name, lines})` | one job: definition, result, log tail |
| `defer.check()` | the idle gate right now |
| `defer.cancel({name})` | cancel a pending job |
| `defer.run({name})` | run a pending job NOW, ignoring the gate (blocks until it finishes) |

The plugin also puts a one-line rule into every session's instructions (`<context key="defer">`)
and registers the chat command:

```
/defer list | check | show NAME | cancel NAME | run NAME | add NAME -- COMMAND [ARGS...]
```

## Permissions

`defer.add` and `defer.run` ask the user through opencode's permission system; the rest are
read-only or cancel-only and do not:

```jsonc
{
  "permissions": [
    { "action": "defer.add", "resource": "*", "effect": "ask" },
    { "action": "defer.run", "resource": "*", "effect": "ask" }
  ]
}
```

`defer.add` passes the job name as its resource (and may be saved per name); `defer.run` never
saves. A site can `deny` `defer.run` outright.

## How the gate decides

**API mode** (`GATE_API_URL` set, e.g. `http://127.0.0.1:4096`) asks the running opencode
server over HTTP with Basic auth (`opencode:<password>`; from `GATE_API_PASSWORD_FILE`, or
`GATE_API_PASSWORD_KEY` in `GATE_API_PASSWORD_ENV_FILE`, or `OPENCODE_PASSWORD` — never logged):

* `GET /api/session/active` lists the sessions whose agent is running right now in the server
  process — authoritative, independent of attached clients or message cadence;
* `GET /api/experimental/job?status=running` lists running background jobs (held while
  `GATE_API_HOLD_JOBS` is enabled, default `1`);
* any active session or running job holds the gate **busy**; otherwise it opens after
  `--quiet` seconds (120) of no writes to the database;
* **any API failure** (connection refused, timeout, 401/403, 5xx, malformed JSON, missing
  password) reports `state: "unknown"` (exit 2), so jobs are held and never opened on an
  unverified state. `clients` and `quiet_attached` apply to legacy DB-only mode only.

Deferred jobs with `gate: "idle"` need **two consecutive idle polls**
(`GATE_IDLE_CONFIRMATIONS`, default `2`; the poller runs every 2 minutes) before they run; a
busy/unknown poll resets the count.

**Legacy DB-only mode** (`GATE_API_URL` empty) reads the opencode SQLite database
**read-only**:

* a session is **busy** while `time_busy > time_idle`;
* a busy session that wrote a message within `--live-window` seconds (600) is a **live turn**;
  a busy session silent for longer is **stalled** and does not hold the gate shut;
* the gate opens when there is no live turn and nothing was written for `--quiet` seconds (120)
  — or `--quiet-attached` (1800) while a client still holds one of the opencode ports
  (`--ports`, default `4096,4097`), so an idle attached client cannot hold it shut for ever.

Exit status: `0` idle, `1` busy, `2` error/unknown. The database defaults to
`$XDG_DATA_HOME/opencode/opencode.db` or `~/.local/share/opencode/opencode.db`; set `GATE_DB`
in `/etc/deferred-run.conf` if opencode's data directory is elsewhere (e.g. a container
bind-mount).

## The broker

```
deferred-run [--json] add --spec-stdin | list | show NAME | log NAME | cancel NAME
deferred-run [--json] run NAME | check | poll | daemon [--interval S] | version
```

Jobs are JSON files in `/var/lib/deferred-run/jobs` (0700), one `<name>.json`, `<name>.log`
per job; the poller runs one job at a time in its own session (`setsid`), records the exit code
and duration, kills a job that exceeds its timeout (process group), and marks a job whose
runner died as failed. `deferred-run.conf` holds the paths and the gate defaults.

Typical uses: recreate the opencode container after a config change, restart a service, apply
package updates — anything that should happen **after** the agent has finished.

## Development

```sh
node --test test/                                  # plugin: spec validation + transport
python3 -m unittest discover -s test/host -p 'test_*.py'   # broker + gate
```

## Licence

GPL-2.0-or-later. Source: <https://forgejo.ronzz.org/ronzz-org/opencode-defer> (GitHub mirror:
<https://github.com/Ron-RONZZ-org/opencode-defer>).
