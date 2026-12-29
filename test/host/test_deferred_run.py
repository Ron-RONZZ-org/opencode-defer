"""Host-side tests for deferred-run and opencode-gate (stdlib unittest, no host needed).

Each test gets its own config file, job directory and fake opencode database, so the suite
never touches /var/lib or the real opencode database.
"""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HOST = Path(__file__).resolve().parents[2] / "host"
DEFERRED = HOST / "deferred-run"
GATE = HOST / "opencode-gate"


def make_db(path: Path, sessions: list[tuple[str, int | None, int | None, int | None]] | None = None) -> None:
    """Fake opencode database: (session_id, time_busy_ms, time_idle_ms, last_message_ms)."""
    if path.exists():
        path.unlink()
    con = sqlite3.connect(path)
    con.execute("create table session_v2 (id text, time_busy integer, time_idle integer)")
    con.execute("create table session_message (session_id text, time_created integer)")
    for session_id, busy, idle, message in sessions or []:
        con.execute("insert into session_v2 values (?,?,?)", (session_id, busy, idle))
        if message is not None:
            con.execute("insert into session_message values (?,?)", (session_id, message))
    con.commit()
    con.close()


class Harness(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db = self.root / "opencode.db"
        self.conf = self.root / "conf"
        self.jobs = self.root / "jobs"
        self.write_conf()
        self.env = {**os.environ, "DEFERRED_RUN_CONFIG": str(self.conf)}

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def write_conf(self, **extra: str) -> None:
        values = {
            "JOBS_DIR": str(self.jobs),
            "LOCK": str(self.root / "lock"),
            "GATE_DB": str(self.db),
            "GATE_PORTS": "1",  # nothing listens on port 1: clients=0
            "GATE_QUIET": "120",
            "GATE_QUIET_ATTACHED": "1800",
            "GATE_LIVE_WINDOW": "600",
        }
        values.update(extra)
        self.conf.write_text("".join(f"{key}={value}\n" for key, value in values.items()))

    def deferred(self, *args: str, spec: dict | None = None, env: dict | None = None) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, str(DEFERRED), "--json", *args],
            input=json.dumps(spec) if spec is not None else "",
            capture_output=True,
            text=True,
            env=env or self.env,
            timeout=60,
        )

    def gate(self, *args: str) -> tuple[dict, int]:
        done = subprocess.run(
            [sys.executable, str(GATE), "--json", *args], capture_output=True, text=True, env=self.env, timeout=30
        )
        return json.loads(done.stdout), done.returncode

    # --- the gate ---------------------------------------------------------------------------

    def test_gate_is_idle_with_no_activity(self) -> None:
        now = int(time.time() * 1000)
        make_db(self.db, [("a", now - 10_000_000, now - 9_000_000, now - 9_000_000)])
        verdict, code = self.gate()
        self.assertEqual(code, 0)
        self.assertEqual(verdict["state"], "idle")
        self.assertEqual(verdict["live_turns"], 0)
        self.assertGreaterEqual(verdict["quiet_s"], 120)

    def test_gate_is_busy_during_a_live_turn(self) -> None:
        now = int(time.time() * 1000)
        make_db(self.db, [("a", now - 1000, now - 900_000, now - 1000)])
        verdict, code = self.gate()
        self.assertEqual(code, 1)
        self.assertEqual(verdict["state"], "busy")
        self.assertEqual(verdict["live_turns"], 1)

    def test_a_stalled_busy_session_does_not_hold_the_gate_shut(self) -> None:
        now = int(time.time() * 1000)
        make_db(self.db, [("a", now - 1000, now - 900_000, now - 2_000_000)])
        verdict, code = self.gate()
        self.assertEqual(code, 0)
        self.assertEqual(verdict["state"], "idle")
        self.assertEqual(verdict["stalled"], 1)

    def test_gate_reports_unknown_without_a_database(self) -> None:
        verdict, code = self.gate()
        self.assertEqual(code, 2)
        self.assertEqual(verdict["state"], "unknown")
        self.assertIn("not found", verdict["error"])

    def test_gate_thresholds_come_from_the_flags(self) -> None:
        now = int(time.time() * 1000)
        make_db(self.db, [("a", now - 10_000_000, now - 30_000, now - 30_000)])  # idle 30 s ago
        verdict, code = self.gate()
        self.assertEqual(code, 1)  # default --quiet 120 has not elapsed
        self.assertEqual(verdict["quiet_needed_s"], 120)
        verdict, code = self.gate("--quiet", "10")
        self.assertEqual(code, 0)
        self.assertEqual(verdict["quiet_needed_s"], 10)

    # --- the queue --------------------------------------------------------------------------

    def test_add_list_cancel(self) -> None:
        added = self.deferred("add", "--spec-stdin", spec={"name": "demo", "argv": ["true"], "gate": "none"})
        self.assertEqual(added.returncode, 0, added.stdout + added.stderr)
        job = json.loads(added.stdout)
        self.assertEqual((job["name"], job["state"], job["gate"]), ("demo", "pending", "none"))
        listed = json.loads(self.deferred("list").stdout)
        self.assertEqual([j["name"] for j in listed["jobs"]], ["demo"])
        cancelled = self.deferred("cancel", "demo")
        self.assertEqual(cancelled.returncode, 0)
        self.assertEqual(json.loads(cancelled.stdout)["state"], "cancelled")

    def test_duplicate_name_is_refused_unless_replace(self) -> None:
        spec = {"name": "demo", "argv": ["true"], "gate": "none"}
        self.assertEqual(self.deferred("add", "--spec-stdin", spec=spec).returncode, 0)
        again = self.deferred("add", "--spec-stdin", spec=spec)
        self.assertEqual(again.returncode, 1)
        self.assertIn("already exists", json.loads(again.stdout)["error"])
        replaced = self.deferred("add", "--spec-stdin", spec={**spec, "replace": True, "argv": ["false"]})
        self.assertEqual(replaced.returncode, 0)
        self.assertEqual(json.loads(replaced.stdout)["argv"], ["false"])

    def test_unknown_spec_field_is_an_error(self) -> None:
        bad = self.deferred("add", "--spec-stdin", spec={"name": "demo", "argv": ["true"], "shel": True})
        self.assertEqual(bad.returncode, 1)
        self.assertIn("unknown spec field", json.loads(bad.stdout)["error"])

    def test_bad_argv_and_names_are_errors(self) -> None:
        for spec in (
            {"name": "demo", "argv": []},
            {"name": "demo", "argv": [""]},
            {"name": "Bad Name", "argv": ["true"]},
            {"name": "demo", "argv": ["true"], "gate": "later"},
        ):
            out = self.deferred("add", "--spec-stdin", spec=spec)
            self.assertEqual(out.returncode, 1, f"{spec} should be refused")
            self.assertIn("error", json.loads(out.stdout))

    def test_poll_defers_while_the_gate_is_busy_then_runs_when_idle(self) -> None:
        now = int(time.time() * 1000)
        make_db(self.db, [("a", now - 1000, now - 900_000, now - 1000)])  # live turn
        self.deferred("add", "--spec-stdin", spec={"name": "gated", "argv": ["sh", "-c", "echo ran-after-gate"]})
        self.deferred("poll")
        job = json.loads(self.deferred("show", "gated").stdout)["job"]
        self.assertEqual(job["state"], "pending")
        self.assertEqual(job["last_gate"]["state"], "busy")
        # the turn ends: idle long ago
        make_db(self.db, [("a", now - 10_000_000, now - 9_000_000, now - 9_000_000)])
        self.deferred("poll")
        shown = json.loads(self.deferred("show", "gated").stdout)
        self.assertEqual(shown["job"]["state"], "done")
        self.assertEqual(shown["job"]["result"]["exit_code"], 0)
        self.assertIn("ran-after-gate", shown["log"])

    def test_run_forces_a_pending_job_past_the_gate(self) -> None:
        self.deferred("add", "--spec-stdin", spec={"name": "gated", "argv": ["true"]})
        out = self.deferred("run", "gated")  # gate is unknown (no db): would never pass
        self.assertEqual(out.returncode, 0, out.stdout)
        job = json.loads(out.stdout)
        self.assertEqual(job["state"], "done")
        self.assertTrue(job["result"]["forced"])

    def test_not_before_holds_a_job_back(self) -> None:
        self.deferred("add", "--spec-stdin", spec={"name": "later", "argv": ["true"], "gate": "none", "not_before": "1h"})
        self.deferred("poll")
        job = json.loads(self.deferred("show", "later").stdout)["job"]
        self.assertEqual(job["state"], "pending")
        self.assertIsNotNone(job["not_before"])

    def test_expires_drops_a_job_that_could_not_run(self) -> None:
        self.deferred(
            "add", "--spec-stdin",
            spec={"name": "stale", "argv": ["true"], "gate": "none", "not_before": "1h", "expires": "1s"},
        )
        time.sleep(1.2)
        self.deferred("poll")
        self.assertEqual(json.loads(self.deferred("show", "stale").stdout)["job"]["state"], "expired")

    def test_timeout_kills_the_job(self) -> None:
        self.deferred("add", "--spec-stdin", spec={"name": "slow", "argv": ["sleep", "30"], "gate": "none", "timeout": "1s"})
        self.deferred("poll")
        shown = json.loads(self.deferred("show", "slow").stdout)
        self.assertEqual(shown["job"]["state"], "failed")
        self.assertTrue(shown["job"]["result"]["timed_out"])
        self.assertIn("timed out", shown["log"])

    def test_argv_is_passed_verbatim_no_shell(self) -> None:
        self.deferred(
            "add", "--spec-stdin",
            spec={"name": "verbatim", "argv": ["sh", "-c", "printf '%s' \"$1\"", "sh", "a b;c'd\"e"], "gate": "none"},
        )
        self.deferred("poll")
        shown = json.loads(self.deferred("show", "verbatim").stdout)
        self.assertEqual(shown["job"]["state"], "done")
        self.assertTrue(shown["log"].endswith("a b;c'd\"e"), shown["log"])

    def test_a_failing_job_is_failed_with_its_exit_code(self) -> None:
        self.deferred("add", "--spec-stdin", spec={"name": "boom", "argv": ["sh", "-c", "exit 3"], "gate": "none"})
        self.deferred("poll")
        job = json.loads(self.deferred("show", "boom").stdout)["job"]
        self.assertEqual(job["state"], "failed")
        self.assertEqual(job["result"]["exit_code"], 3)

    def test_check_reports_the_gate(self) -> None:
        now = int(time.time() * 1000)
        make_db(self.db, [("a", now - 10_000_000, now - 9_000_000, now - 9_000_000)])
        out = self.deferred("check")
        self.assertEqual(out.returncode, 0)
        self.assertEqual(json.loads(out.stdout)["state"], "idle")

    def test_cancel_refuses_a_finished_job(self) -> None:
        self.deferred("add", "--spec-stdin", spec={"name": "donejob", "argv": ["true"], "gate": "none"})
        self.deferred("poll")
        out = self.deferred("cancel", "donejob")
        self.assertEqual(out.returncode, 1)
        self.assertIn("only a pending job", json.loads(out.stdout)["error"])


if __name__ == "__main__":
    unittest.main()
