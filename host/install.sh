#!/usr/bin/env bash
# install.sh — install the deferred-run host side (deferred-run, opencode-gate, timer, config).
#
#   sudo ./install.sh              install to /usr/local + enable the systemd timer (2 min)
#   sudo ./install.sh --cron       use /etc/cron.d/deferred-run instead of systemd
#   ./install.sh --daemon          print how to run `deferred-run daemon` (no service manager)
#   sudo ./install.sh --uninstall  stop and remove the timer, units and scripts
#   sudo ./install.sh --purge      ... and delete the job queue (/var/lib/deferred-run)
#
# The scripts are plain python3 (stdlib only). Nothing is downloaded.
set -euo pipefail

PREFIX=/usr/local
CONF=/etc/deferred-run.conf
UNIT_DIR=/etc/systemd/system
CRON_FILE=/etc/cron.d/deferred-run
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

mode=""
purge=0
for arg in "$@"; do
	case "$arg" in
	--cron) mode=cron ;;
	--daemon) mode=daemon ;;
	--uninstall)
		mode=uninstall
		;;
	--purge)
		mode=uninstall
		purge=1
		;;
	-h | --help)
		sed -n '2,12p' "$0"
		exit 0
		;;
	*)
		echo "install.sh: unknown argument $arg" >&2
		exit 2
		;;
	esac
done

need_root() {
	if [ "$(id -u)" -ne 0 ]; then
		echo "install.sh: must run as root (use sudo)" >&2
		exit 1
	fi
}

if [ "$mode" = "daemon" ]; then
	cat <<EOF
No service manager: run the poller directly (for example under tmux, launchd, or your own unit):

  $HERE/deferred-run daemon --interval 120 >/dev/null 2>&1 &

Install the two scripts and the config by hand with:

  install -m 0755 $HERE/deferred-run $PREFIX/sbin/deferred-run
  install -m 0755 $HERE/opencode-gate $PREFIX/sbin/opencode-gate
  install -m 0644 $HERE/deferred-run.conf $CONF

The plugin option "runner" (or PATH) must point at deferred-run.
EOF
	exit 0
fi

if [ "$mode" = "uninstall" ]; then
	need_root
	if command -v systemctl >/dev/null 2>&1; then
		systemctl disable --now deferred-run.timer >/dev/null 2>&1 || true
		rm -f "$UNIT_DIR/deferred-run.service" "$UNIT_DIR/deferred-run.timer"
		systemctl daemon-reload >/dev/null 2>&1 || true
	fi
	rm -f "$CRON_FILE" "$PREFIX/sbin/deferred-run" "$PREFIX/sbin/opencode-gate"
	if [ "$purge" = 1 ]; then
		rm -rf /var/lib/deferred-run
	fi
	echo "deferred-run uninstalled${purge:+ (queue purged)}"
	exit 0
fi

need_root

install -d -m 0755 "$PREFIX/sbin"
install -m 0755 "$HERE/deferred-run" "$PREFIX/sbin/deferred-run"
install -m 0755 "$HERE/opencode-gate" "$PREFIX/sbin/opencode-gate"
if [ ! -f "$CONF" ]; then
	install -m 0644 "$HERE/deferred-run.conf" "$CONF"
	echo "installed $CONF (defaults)"
fi
install -d -m 0700 /var/lib/deferred-run/jobs

if [ "$mode" = "cron" ] || ! command -v systemctl >/dev/null 2>&1; then
	install -d -m 0755 "$(dirname "$CRON_FILE")"
	cat >"$CRON_FILE" <<EOF
# deferred-run: poll the queue every 2 minutes (installed by opencode-defer/host/install.sh)
*/2 * * * * root $PREFIX/sbin/deferred-run poll >/dev/null 2>&1
EOF
	chmod 0644 "$CRON_FILE"
	echo "installed $CRON_FILE (every 2 minutes)"
	echo "deferred-run installed: $PREFIX/sbin/deferred-run, $PREFIX/sbin/opencode-gate"
	exit 0
fi

install -m 0644 "$HERE/systemd/deferred-run.service" "$UNIT_DIR/deferred-run.service"
install -m 0644 "$HERE/systemd/deferred-run.timer" "$UNIT_DIR/deferred-run.timer"
# honour a non-default --prefix/--unit dir in the service's ExecStart
sed -i "s|/usr/local/sbin/deferred-run|$PREFIX/sbin/deferred-run|" "$UNIT_DIR/deferred-run.service"
systemctl daemon-reload
systemctl enable --now deferred-run.timer
systemctl list-timers deferred-run.timer --no-pager | sed -n '1,3p'
echo "deferred-run installed and polling every 2 minutes (journalctl -u deferred-run)"
