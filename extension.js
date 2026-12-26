// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {DockManager} from './docking.js';
import {Gio, GLib} from './dependencies/gi.js';
import {visibleWindow} from './launcherVisibility.js';
import {Extension} from './dependencies/shell/extensions/extension.js';
import {ExtensionUtils} from './dependencies/shell/misc.js';
import {Main} from './dependencies/shell/ui.js';

const TASKS_UUID = 'tasks-in-panel-adaptive@eidrien.local';
const TASKS_WORKSPACE_KEY = 'show-active-workspace';
const {ExtensionState} = ExtensionUtils;

// We export this so it can be accessed by other extensions
export let dockManager;

export default class DashToDockExtension extends Extension.Extension {
    enable() {
        // TODO: Remove this when upstream will disable extensions on shutdown
        // See: https://gitlab.gnome.org/GNOME/gnome-shell/-/merge_requests/4214
        this._shutdownID = global.connect('shutdown', () => this.disable());
        this.displayedTaskWindows = null; // Unavailable until the peer publishes a snapshot.
        this.tasksWorkspaceOnly = false;
        dockManager = new DockManager(this);
        const settings = this.getSettings('org.gnome.shell.extensions.dash-to-dock');
        if (!settings.get_boolean('retain-unavailable-applications')) {
            const ids = settings.get_strv('hidden-applications');
            const retained = ids.filter(id => Gio.DesktopAppInfo.new(id));
            if (retained.length !== ids.length)
                settings.set_strv('hidden-applications', retained);
        }
        this._visibilitySignals = [];
        this._visibilityWindows = new Map();
        const connect = (object, signal, callback) =>
            this._visibilitySignals.push([object, object.connect(signal, callback)]);
        const queueRedisplay = () =>
            DockManager.allDocks.forEach(dock => dock.dash._queueRedisplay());
        const queueTaskRedisplay = () => {
            if (this.displayedTaskWindows)
                queueRedisplay();
        };
        const updateTaskWindows = windows => {
            const previous = this.displayedTaskWindows;
            if (previous?.size === windows.length && windows.every(window => previous.has(window)))
                return;
            this.displayedTaskWindows = new Set(windows);
            queueRedisplay();
        };
        const bindTasks = () => {
            this._unbindTasks?.();
            this._unbindTasks = null;
            if (this.displayedTaskWindows)
                queueRedisplay();
            this.displayedTaskWindows = null;
            this.tasksWorkspaceOnly = false;

            const peer = Main.extensionManager.lookup(TASKS_UUID);
            if (peer?.state !== (ExtensionState.ACTIVE ?? ExtensionState.ENABLED) ||
                typeof peer.stateObj?.watchDisplayedWindows !== 'function')
                return;

            try {
                const unwatch = peer.stateObj.watchDisplayedWindows(updateTaskWindows);
                if (typeof unwatch !== 'function') {
                    this.displayedTaskWindows = null;
                    return;
                }
                this._unbindTasks = unwatch;
                // The filter can change without changing the activation targets.
                const taskSettings = peer.stateObj.getSettings?.();
                if (taskSettings?.settings_schema.has_key(TASKS_WORKSPACE_KEY)) {
                    const updateWorkspaceFilter = () => {
                        this.tasksWorkspaceOnly = taskSettings.get_boolean(TASKS_WORKSPACE_KEY);
                        queueRedisplay();
                    };
                    const id = taskSettings.connect(`changed::${TASKS_WORKSPACE_KEY}`, updateWorkspaceFilter);
                    this._unbindTasks = () => {
                        taskSettings.disconnect(id);
                        unwatch();
                    };
                    updateWorkspaceFilter();
                }
            } catch (error) {
                if (!this._unbindTasks)
                    this.displayedTaskWindows = null;
                logError(error, 'Dash-to-Dock could not watch displayed panel tasks');
            }
        };
        // Shell can disable and recreate a peer when rebasing extension order.
        // The state notification may belong to the extension that caused the rebase.
        connect(Main.extensionManager, 'extension-state-changed', bindTasks);
        bindTasks();
        connect(dockManager.windowTracker, 'tracked-windows-changed', queueTaskRedisplay);
        const refresh = () => {
            if (this._visibilityIdle)
                return;
            this._visibilityIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._visibilityIdle = 0;
                DockManager.allDocks.forEach(dock => dock.dash.resetAppIcons());
                return GLib.SOURCE_REMOVE;
            });
        };
        const watch = window => {
            let visible = visibleWindow(window, DockManager.settings);
            const changed = () => {
                const next = visibleWindow(window, DockManager.settings);
                if (next === visible)
                    return;
                visible = next;
                refresh();
            };
            this._visibilityWindows.set(window, changed);
            for (const signal of ['notify::maximized-horizontally',
                'notify::maximized-vertically', 'notify::fullscreen',
                'notify::is-fullscreen', 'size-changed'])
                connect(window, signal, changed);
            for (const signal of ['workspace-changed', 'notify::minimized', 'notify::skip-taskbar',
                'notify::urgent', 'notify::demands-attention'])
                connect(window, signal, queueTaskRedisplay);
            connect(window, 'unmanaged', () => {
                this._visibilityWindows.delete(window);
                this._visibilitySignals = this._visibilitySignals.filter(([object, id]) => {
                    if (object !== window)
                        return true;
                    object.disconnect(id);
                    return false;
                });
            });
        };
        global.get_window_actors().forEach(actor => watch(actor.meta_window));
        connect(global.display, 'window-created', (_display, window) => watch(window));
        for (const key of ['hidden-applications', 'hide-floating-windows', 'hide-transient-windows']) {
            connect(settings, `changed::${key}`, () => {
                this._visibilityWindows.forEach(changed => changed());
                refresh();
            });
        }
    }

    disable() {
        this._unbindTasks?.();
        this._unbindTasks = null;
        this.displayedTaskWindows = null;
        this.tasksWorkspaceOnly = false;
        if (this._visibilityIdle)
            GLib.source_remove(this._visibilityIdle);
        this._visibilityIdle = 0;
        for (const [object, id] of this._visibilitySignals ?? [])
            object.disconnect(id);
        this._visibilitySignals = [];
        this._visibilityWindows?.clear();
        global.disconnect(this._shutdownID);
        delete this._shutdownID;
        dockManager?.destroy();
        dockManager = null;
    }
}
