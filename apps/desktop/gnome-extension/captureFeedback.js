import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Meta from "gi://Meta";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { findCaptureDestination } from "./feedbackGeometry.js";

export class CaptureFeedback {
  begin(sender, pid) {
    this.dispose();
    const session = { sender, pid };
    this._session = session;
    this._watch = Gio.bus_watch_name_on_connection(
      Gio.DBus.session,
      sender,
      Gio.BusNameWatcherFlags.NONE,
      null,
      () => {
        if (this._session === session) this.dispose();
      },
    );
    this._timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 6000, () => {
      this._timeout = 0;
      this.dispose();
      return GLib.SOURCE_REMOVE;
    });
  }

  _owned(sender) {
    if (
      !this._session ||
      this._session.sender !== sender ||
      Main.sessionMode.isLocked ||
      Main.sessionMode.isGreeter
    ) {
      throw new Error("No active capture belongs to this caller.");
    }
    return this._session;
  }

  async activate(sender, title) {
    const session = this._owned(sender);
    if (session.target) return;
    const find = () =>
      findCaptureDestination(
        global
          .get_window_actors()
          .map((actor) => actor.meta_window)
          .filter((window) => window.get_window_type() === Meta.WindowType.NORMAL),
        session.pid,
        title,
      );
    const target =
      find() ??
      (await new Promise((resolve) => {
        const check = () => {
          const window = find();
          if (window) finish(window);
        };
        let timeout;
        const mapped = global.window_manager.connect("map", check);
        const finish = (window) => {
          global.window_manager.disconnect(mapped);
          if (timeout) GLib.source_remove(timeout);
          this._cancelActivation = null;
          resolve(window);
        };
        this._cancelActivation = () => finish(undefined);
        timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
          timeout = 0;
          finish(undefined);
          return GLib.SOURCE_REMOVE;
        });
        check();
      }));
    if (this._owned(sender) !== session || !target)
      throw new Error("T3 Code's window is not available for activation.");
    session.target = target;
    Main.activateWindow(target, global.get_current_time());
  }

  dispose() {
    this._session = null;
    this._cancelActivation?.();
    if (this._watch) Gio.bus_unwatch_name(this._watch);
    if (this._timeout) GLib.source_remove(this._timeout);
    this._watch = 0;
    this._timeout = 0;
  }
}
