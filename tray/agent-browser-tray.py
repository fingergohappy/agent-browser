#!/usr/bin/env python3
"""System tray icon for Agent Browser (AyatanaAppIndicator3 + GTK3)."""

import json
import os
import signal
import socket
import subprocess
import sys
import threading
from pathlib import Path

if not os.environ.get("DISPLAY") and not os.environ.get("WAYLAND_DISPLAY"):
    print("[agent-browser-tray] No DISPLAY or WAYLAND_DISPLAY set; exiting cleanly.")
    sys.exit(0)

try:
    import gi

    gi.require_version("Gtk", "3.0")
    try:
        gi.require_version("AyatanaAppIndicator3", "0.1")
        from gi.repository import AyatanaAppIndicator3 as AppIndicator3
    except (ValueError, ImportError):
        gi.require_version("AppIndicator3", "0.1")
        from gi.repository import AppIndicator3

    from gi.repository import GLib, Gtk
except Exception as exc:
    print(f"[agent-browser-tray] GTK/AppIndicator unavailable ({exc}); exiting cleanly.")
    sys.exit(0)

PROJECT_DIR = Path(__file__).resolve().parent.parent
ASSETS_DIR = PROJECT_DIR / "assets"
CLI_BIN = Path.home() / ".local" / "bin" / "agent-browser"
CHROME_UNIT = "agent-browser-chrome.service"
DAEMON_UNIT = "agent-browser-daemon.service"
RUNTIME_DIR = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
SOCKET_PATH = Path(os.environ.get("AGENT_BROWSER_SOCKET", str(RUNTIME_DIR / "agent-browser" / "daemon.sock")))


def unit_is_active(unit: str) -> bool:
    try:
        res = subprocess.run(
            ["systemctl", "--user", "is-active", "--quiet", unit],
            timeout=2,
            check=False,
        )
        return res.returncode == 0
    except Exception:
        return False


def query_daemon_health():
    if not SOCKET_PATH.exists():
        return None
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(0.6)
    try:
        s.connect(str(SOCKET_PATH))
        s.sendall(b"GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        chunks = []
        while True:
            data = s.recv(4096)
            if not data:
                break
            chunks.append(data)
        raw = b"".join(chunks).decode("utf-8", errors="replace")
        sep = raw.find("\r\n\r\n")
        if sep == -1:
            return None
        payload = json.loads(raw[sep + 4 :])
        return payload if payload.get("ok") else None
    except Exception:
        return None
    finally:
        try:
            s.close()
        except Exception:
            pass


class AgentBrowserTray:
    def __init__(self):
        self.busy = False

        self.indicator = AppIndicator3.Indicator.new(
            "agent-browser-tray",
            "agent-browser-idle",
            AppIndicator3.IndicatorCategory.APPLICATION_STATUS,
        )
        if ASSETS_DIR.is_dir():
            self.indicator.set_icon_theme_path(str(ASSETS_DIR))
        self.indicator.set_status(AppIndicator3.IndicatorStatus.ACTIVE)
        self.indicator.set_title("Agent Browser")

        self.menu = Gtk.Menu()

        self.item_status = Gtk.MenuItem(label="○ 检查状态中...")
        self.item_status.set_sensitive(False)
        self.menu.append(self.item_status)

        self.menu.append(Gtk.SeparatorMenuItem())

        self.item_start = Gtk.MenuItem(label="启动服务 (Chrome + Daemon)")
        self.item_start.connect("activate", lambda _: self.run_cli_async(["start", "--notify"]))
        self.menu.append(self.item_start)

        self.item_stop = Gtk.MenuItem(label="停止服务")
        self.item_stop.connect("activate", lambda _: self.run_cli_async(["stop", "--notify"]))
        self.menu.append(self.item_stop)

        self.item_restart_daemon = Gtk.MenuItem(label="重启 Daemon (保留登录态)")
        self.item_restart_daemon.connect("activate", lambda _: self.run_cli_async(["restart-daemon", "--notify"]))
        self.menu.append(self.item_restart_daemon)

        self.item_chrome_only = Gtk.MenuItem(label="仅启动 Chrome (手动登录)")
        self.item_chrome_only.connect("activate", lambda _: self.run_cli_async(["chrome", "--notify"]))
        self.menu.append(self.item_chrome_only)

        self.menu.append(Gtk.SeparatorMenuItem())

        self.item_quit = Gtk.MenuItem(label="退出托盘")
        self.item_quit.connect("activate", lambda _: Gtk.main_quit())
        self.menu.append(self.item_quit)

        self.menu.show_all()
        self.indicator.set_menu(self.menu)

        self.refresh_status()
        GLib.timeout_add_seconds(3, self.refresh_status)

    def run_cli_async(self, args):
        if self.busy:
            return
        self.busy = True
        self._set_busy_ui(True)

        def worker():
            try:
                cmd = [str(CLI_BIN), *args] if CLI_BIN.exists() else ["agent-browser", *args]
                subprocess.run(cmd, check=False, timeout=45)
            except Exception as exc:
                subprocess.run(
                    ["notify-send", "-a", "Agent Browser", "-u", "critical", "Agent Browser 操作失败", str(exc)],
                    check=False,
                )
            finally:
                GLib.idle_add(self._finish_action)

        threading.Thread(target=worker, daemon=True).start()

    def _set_busy_ui(self, busy: bool):
        for item in (self.item_start, self.item_stop, self.item_restart_daemon, self.item_chrome_only):
            item.set_sensitive(not busy)

    def _finish_action(self):
        self.busy = False
        self.refresh_status()
        return False

    def refresh_status(self):
        if self.busy:
            return True

        chrome_on = unit_is_active(CHROME_UNIT)
        daemon_on = unit_is_active(DAEMON_UNIT)
        health = query_daemon_health() if daemon_on else None

        if chrome_on and daemon_on:
            tabs = health.get("tabsCount") if health else "?"
            self.indicator.set_icon_full("agent-browser-active", "Agent Browser 运行中")
            self.item_status.set_label(f"● 运行中 (Chrome + Daemon · {tabs} 个标签页)")
            self.item_start.set_sensitive(False)
            self.item_stop.set_sensitive(True)
            self.item_restart_daemon.set_sensitive(True)
            self.item_chrome_only.set_sensitive(False)
        elif chrome_on:
            self.indicator.set_icon_full("agent-browser-active", "仅 Chrome 运行中")
            self.item_status.set_label("◐ 仅 Chrome 运行中 (Daemon 未启动)")
            self.item_start.set_sensitive(True)
            self.item_stop.set_sensitive(True)
            self.item_restart_daemon.set_sensitive(True)
            self.item_chrome_only.set_sensitive(False)
        else:
            self.indicator.set_icon_full("agent-browser-idle", "Agent Browser 已停止")
            self.item_status.set_label("○ 已停止")
            self.item_start.set_sensitive(True)
            self.item_stop.set_sensitive(False)
            self.item_restart_daemon.set_sensitive(False)
            self.item_chrome_only.set_sensitive(True)

        return True


def main():
    ok, _ = Gtk.init_check([])
    if not ok:
        print("[agent-browser-tray] Cannot open display server; exiting cleanly.")
        sys.exit(0)
    signal.signal(signal.SIGINT, lambda *_: Gtk.main_quit())
    signal.signal(signal.SIGTERM, lambda *_: Gtk.main_quit())
    AgentBrowserTray()
    Gtk.main()


if __name__ == "__main__":
    main()
