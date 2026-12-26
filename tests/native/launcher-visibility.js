// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: MIT
/* global global */
/* eslint-disable no-await-in-loop */
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const root = GLib.getenv('REVIEW_ROOT');
const dockUuid = 'dash-to-dock-adaptive@eidrien.local';
const tasksUuid = 'tasks-in-panel-adaptive@eidrien.local';
const cubeUuid = 'desktop-cube-adaptive@eidrien.local';
const vshellUuid = 'vertical-workspaces@G-dH.github.com';
const bridgeUuid = 'window-wheel-core@eidrien.local';
const flyPieUuid = 'flypie@schneegans.github.com';
const prefix = 'org.eidrien.D2DReview';
const wait = ms => new Promise(resolve => GLib.timeout_add(0, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

export default class LauncherVisibilityProbe extends Extension {
    enable() {
        this.run().catch(error => GLib.file_set_contents(`${root}/result.json`,
            JSON.stringify({error: String(error), stack: error.stack})));
    }

    disable() {}

    async run() {
        const checks = [];
        const until = async (condition, label) => {
            for (let i = 0; i < 160; i++) {
                if (condition()) {
                    checks.push(label);
                    GLib.file_set_contents(`${root}/progress.json`, JSON.stringify(checks));
                    return;
                }
                await wait(75);
            }
            throw Error(label);
        };
        const setEnabled = async (uuid, active) => {
            const manager = Main.extensionManager;
            if (active)
                manager.enableExtension(uuid);
            else
                manager.disableExtension(uuid);
            await until(() => (manager.lookup(uuid)?.state === 1) === active,
                `${uuid}: ${active ? 'enabled' : 'disabled'}`);
            // Let GNOME finish refreshing extension order and actors.
            await wait(250);
        };
        await until(() => !Main.layoutManager._startingUp, 'Shell startup finished');
        Main.overview.hide();
        new Gio.Settings({schema_id: 'org.gnome.desktop.interface'}).set_boolean('enable-animations', false);
        const shellSettings = new Gio.Settings({schema_id: 'org.gnome.shell'});
        const favorites = ['First', 'Idle'].map(name => `${prefix}${name}.desktop`);
        shellSettings.set_strv('favorite-apps', favorites);
        await setEnabled(dockUuid, true);
        const lookup = uuid => Main.extensionManager.lookup(uuid);
        const dock = await import(Gio.File.new_for_path(`${lookup(dockUuid).path}/extension.js`).get_uri());
        const settings = lookup(dockUuid).stateObj.getSettings('org.gnome.shell.extensions.dash-to-dock');
        const hasIcon = (name, target = dock.dockManager.mainDock) => target?.dash.getAppIcons()
            .some(icon => icon.app.get_id() === `${prefix}${name}.desktop`);
        const visible = (name, expected, label) => until(() => hasIcon(name) === expected, label);
        const pin = (name, pinned) => {
            const id = `${prefix}${name}.desktop`;
            const ids = shellSettings.get_strv('favorite-apps').filter(favorite => favorite !== id);
            shellSettings.set_strv('favorite-apps', pinned ? [id, ...ids] : ids);
        };
        const manager = global.workspace_manager;
        const workspace = manager.get_active_workspace();
        const otherWorkspace = manager.get_workspace_by_index(1);
        const switchTo = async target => {
            target.activate(global.get_current_time());
            await until(() => manager.get_active_workspace() === target, 'Requested workspace is active');
        };
        const findWindow = title => global.get_window_actors()
            .map(actor => actor.meta_window).find(window => window.title === title);
        const launch = async (name, title) => {
            Gio.Subprocess.new(['gjs', '-m', `${root}/client.js`, `${prefix}${name}`, title], 0);
            await until(() => findWindow(title)?.get_frame_rect().width > 0, `${title} mapped`);
            return findWindow(title);
        };
        await visible('Idle', true, 'Favorite with no windows stays visible');
        const first = await launch('First', 'First window');
        const second = await launch('Second', 'Second window');
        await visible('First', true, 'Running favorite is visible');
        await visible('Second', true, 'Running non-favorite is visible');
        first.minimize();
        second.minimize();
        await until(() => first.minimized && second.minimized, 'Both windows are minimized');
        await wait(350);
        await until(() => hasIcon('First') && hasIcon('Second'),
            'Minimized launchers remain available with TIP-A disabled');
        second.change_workspace(otherWorkspace);
        await wait(300);
        await visible('Second', true, 'Standalone dock keeps an inactive minimized window accessible');
        second.change_workspace(workspace);

        const extras = JSON.parse(GLib.getenv('REVIEW_EXTENSIONS'));
        const taskExtension = () => lookup(tasksUuid)?.stateObj;
        if (extras.includes(tasksUuid)) {
            if (extras.includes(vshellUuid))
                await setEnabled(vshellUuid, true);
            if (extras.includes(cubeUuid))
                await setEnabled(cubeUuid, true);
            await setEnabled(tasksUuid, true);
        }
        if (extras.includes(tasksUuid) && typeof taskExtension().watchDisplayedWindows !== 'function') {
            second.change_workspace(otherWorkspace);
            await wait(350);
            await until(() => hasIcon('First') && hasIcon('Second'),
                'Older TIP-A without the activation-target API retains ordinary dock behavior');
        } else if (extras.includes(tasksUuid)) {
            const taskSettings = taskExtension().getSettings();
            taskSettings.set_string('hover-action', 'none');
            const tasks = () => taskExtension()._bar;
            await visible('First', false, 'Represented minimized favorite is hidden');
            await visible('Second', false, 'Represented minimized running launcher is hidden');

            tasks().tasks.get(second).activate(Clutter.BUTTON_PRIMARY);
            await until(() => global.display.focus_window === second,
                'A different window has focus before opening the minimized task menu');
            if (taskSettings.settings_schema.has_key('application-menu-on-right-click'))
                await this.checkMenu(first, tasks, until, extras, setEnabled);
            second.minimize();

            tasks().tasks.get(first).activate(Clutter.BUTTON_PRIMARY);
            await visible('First', true, 'Task activation restores its launcher');
            first.minimize();
            await visible('First', false, 'Minimization hides the represented launcher again');
            const another = await launch('First', 'Another first window');
            await visible('First', true, 'A new unminimized sibling restores the launcher');
            another.minimize();
            await visible('First', false, 'All minimized siblings are covered by separate tasks');

            taskSettings.set_boolean('group-windows', true);
            await visible('First', true, 'A single grouped task cannot cover two relevant windows');
            await visible('Second', false, 'A grouped task still covers its single window');
            taskSettings.set_boolean('group-windows', false);
            await visible('First', false, 'Ungrouping restores exact task coverage');
            taskSettings.set_boolean('show-focused-window', true);
            await visible('First', true, 'Menu-only tasks do not hide launchers');
            taskSettings.set_boolean('show-focused-window', false);
            await visible('First', false, 'Actionable task coverage resumes');

            taskSettings.set_boolean('show-active-workspace', true);
            another.change_workspace(otherWorkspace);
            await visible('First', true, 'Pinned launcher still requires coverage for inactive minimized windows');
            pin('First', false);
            await visible('First', false, 'Unpinned launcher can omit a minimized sibling on an inactive workspace');
            another.unminimize();
            await visible('First', true, 'Unminimizing an inactive sibling restores the launcher');
            another.minimize();
            await visible('First', false, 'Minimizing the inactive sibling hides the launcher again');
            pin('First', true);
            await visible('First', true, 'Re-pinning restores the launcher when its snapshot is unchanged');
            settings.set_boolean('isolate-workspaces', true);
            await visible('First', false, 'D2D workspace isolation excludes the uncovered window');
            first.change_workspace(otherWorkspace);
            await visible('First', true, 'An isolated favorite with zero relevant windows remains pinned');
            await switchTo(otherWorkspace);
            await visible('First', false, 'Switching workspace restores task coverage');
            await switchTo(workspace);
            settings.set_boolean('isolate-workspaces', false);
            second.change_workspace(otherWorkspace);
            const targets = () => {
                let windows;
                const unsubscribe = taskExtension().watchDisplayedWindows(snapshot => {
                    windows = snapshot;
                });
                unsubscribe();
                return windows;
            };
            await until(() => targets().length === 0, 'Workspace filtering produces an empty activation snapshot');
            await visible('Second', false, 'An empty filtered snapshot permits suppression of an inactive unpinned launcher');
            await visible('First', true, 'An empty filtered snapshot keeps an inactive pinned launcher');

            taskSettings.set_boolean('show-focused-window', true);
            await until(() => tasks().options.focusedOnly && targets().length === 0,
                'Focused-only mode keeps the activation snapshot empty');
            taskSettings.set_boolean('show-active-workspace', false);
            await visible('Second', true, 'Disabling workspace filtering restores access with the same empty snapshot');
            taskSettings.set_boolean('show-active-workspace', true);
            await visible('Second', false, 'Enabling workspace filtering hides an inactive launcher with the same snapshot');
            pin('Second', true);
            await visible('Second', true, 'Pinning an inactive launcher restores it with an empty snapshot');
            pin('Second', false);
            await visible('Second', false, 'Unpinning hides the inactive minimized launcher with an empty snapshot');
            await switchTo(otherWorkspace);
            await visible('Second', true, 'A newly active window requires an actual task target');
            await switchTo(workspace);
            await visible('Second', false, 'Switching away hides the inactive launcher with no target');
            second.change_workspace(workspace);
            await visible('Second', true, 'Moving a minimized window onto the active workspace restores access');
            second.change_workspace(otherWorkspace);
            await visible('Second', false, 'Moving a minimized window off the active workspace hides its launcher');
            second.stick();
            await visible('Second', true, 'A sticky minimized window requires coverage on every workspace');
            taskSettings.set_boolean('show-focused-window', false);
            await until(() => targets().includes(second), 'TIP-A publishes the sticky window as an activation target');
            await visible('Second', false, 'Actual task coverage hides the sticky minimized launcher');
            second.unstick();
            second.change_workspace(otherWorkspace);
            await until(() => targets().length === 0, 'Unsticking and moving removes the task target');
            await setEnabled(tasksUuid, false);
            await visible('Second', true, 'Disabling TIP-A restores access even when its last snapshot was empty');
            await setEnabled(tasksUuid, true);
            await visible('Second', false, 'Re-enabling TIP-A applies the workspace filter with an empty snapshot');

            first.change_workspace(workspace);
            another.change_workspace(workspace);
            second.change_workspace(workspace);
            taskSettings.set_boolean('show-active-workspace', false);
            await visible('First', false, 'Global workspace coverage restored');

            if (Main.layoutManager.monitors.length > 1) {
                const primary = Main.layoutManager.primaryIndex;
                const secondary = Main.layoutManager.monitors.find(monitor => monitor.index !== primary).index;
                taskSettings.set_boolean('show-active-workspace', true);
                taskSettings.set_boolean('show-panel-monitor-only', true);
                another.move_to_monitor(secondary);
                await visible('First', true, 'TIP-A monitor filtering exposes an uncovered relevant window');
                pin('First', false);
                await wait(250);
                await visible('First', true, 'Monitor filtering retains the fallback for an active unpinned launcher');
                settings.set_boolean('isolate-monitors', true);
                settings.set_boolean('multi-monitor', true);
                await until(() => dock.dockManager.getDockByMonitor(secondary), 'Secondary dock rebuilt');
                await visible('First', false, 'Primary dock considers only its represented window');
                await until(() => hasIcon('First', dock.dockManager.getDockByMonitor(secondary)),
                    'Secondary dock keeps the uncovered launcher visible');
                pin('First', true);
                another.move_to_monitor(primary);
                settings.set_boolean('multi-monitor', false);
                settings.set_boolean('isolate-monitors', false);
                await visible('First', false, 'Moving the uncovered window back restores coverage');
            }

            settings.set_boolean('adaptive-app-order', false);
            settings.set_boolean('show-running', false);
            await wait(250);
            await until(() => !hasIcon('First') && hasIcon('Idle'), 'Favorites-only mode hides only the covered favorite');
            settings.set_boolean('show-running', true);
            await setEnabled(tasksUuid, false);
            await visible('First', true, 'Disabling TIP-A restores the minimized favorite');
            await visible('Second', true, 'Disabling TIP-A restores the non-favorite');
            await setEnabled(tasksUuid, true);
            await visible('First', false, 'Re-enabling TIP-A resubscribes from D2D');
            if (extras.includes(cubeUuid)) {
                const oldBar = tasks();
                await setEnabled(cubeUuid, false);
                await until(() => tasks() && tasks() !== oldBar, 'Shell recreated the TIP-A task bar during rebasing');
                taskSettings.set_boolean('group-windows', true);
                await visible('First', true, 'TIP-A publishes changes after Shell rebases extension order');
                taskSettings.set_boolean('group-windows', false);
                await visible('First', false, 'Coverage recovers after the rebased group is expanded');
                taskSettings.set_boolean('show-active-workspace', false);
                second.change_workspace(otherWorkspace);
                taskSettings.set_boolean('show-focused-window', true);
                await until(() => targets().length === 0 && hasIcon('Second'),
                    'An empty focused-only snapshot restores access after rebasing');
                taskSettings.set_boolean('show-active-workspace', true);
                await visible('Second', false, 'The rebased peer applies a workspace filter change with the same snapshot');
                taskSettings.set_boolean('show-active-workspace', false);
                await visible('Second', true, 'Turning off the workspace filter after rebasing restores access');
                second.change_workspace(workspace);
                taskSettings.set_boolean('show-focused-window', false);
                await visible('Second', false, 'Restoring task coverage after rebasing hides the launcher again');
            }
            await setEnabled(dockUuid, false);
            await setEnabled(dockUuid, true);
            await visible('First', false, 'Re-enabling D2D reads the active TIP-A snapshot');
            another.delete(global.get_current_time());
            first.delete(global.get_current_time());
            await visible('First', true, 'Closing the last covered window restores its pinned launcher');
            await until(() => shellSettings.get_strv('favorite-apps').join() === favorites.join(),
                'Favorite membership remains intact');
        }

        await setEnabled(dockUuid, false);
        if (extras.includes(tasksUuid))
            await setEnabled(tasksUuid, false);
        for (const uuid of [bridgeUuid, flyPieUuid, cubeUuid, vshellUuid]) {
            if (lookup(uuid)?.state === 1)
                await setEnabled(uuid, false);
        }
        GLib.file_set_contents(`${root}/result.json`, JSON.stringify({
            pass: true, shell: Config.PACKAGE_VERSION, monitors: Main.layoutManager.monitors.length, checks,
        }));
    }

    async checkMenu(window, tasks, until, extras, setEnabled) {
        const backend = Clutter.get_default_backend?.() ?? global.stage.get_context().get_backend();
        const keyboard = backend.get_default_seat().create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        const openTaskMenu = async () => {
            const task = tasks().tasks.get(window);
            await until(() => task.mapped, 'Minimized task is mapped for input');
            // The TIP-A interaction probe covers pointer delivery. Exercise
            // the actual button handler here with the companion extensions active.
            task.emit('clicked', Clutter.BUTTON_SECONDARY);
        };
        const dismiss = async () => {
            await wait(200);
            keyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Escape, Clutter.KeyState.PRESSED);
            keyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Escape, Clutter.KeyState.RELEASED);
        };
        const activeMenu = () => Main.wm._windowMenuManager._manager.activeMenu;
        Main.overview.show();
        await until(() => Main.overview.visible && !Main.overview.animationInProgress, 'Overview shown');
        await openTaskMenu();
        await until(() => activeMenu()?.isOpen && window.minimized && Main.overview.visible,
            'Hidden launcher has a native window menu through its minimized task in Overview');
        await dismiss();
        await until(() => !activeMenu(), 'Native menu dismissed');
        Main.overview.hide();
        await until(() => !Main.overview.visible, 'Overview hidden');
        if (!extras.includes(bridgeUuid) || !extras.includes(flyPieUuid))
            return;

        await setEnabled(flyPieUuid, true);
        await setEnabled(bridgeUuid, true);
        const bridge = Main.extensionManager.lookup(bridgeUuid).stateObj;
        const bridgeSettings = bridge.metadata['settings-schema'] ? bridge.getSettings() : null;
        if (!bridgeSettings?.settings_schema.has_key('replace-window-menu')) {
            await openTaskMenu();
            await until(() => activeMenu()?.isOpen && window.minimized,
                'Native task menu works with Window Wheel Core and Fly-Pie enabled');
            await dismiss();
            await until(() => !activeMenu(), 'Native menu dismissed with companions enabled');
            return;
        }

        const flyPie = Main.extensionManager.lookup(flyPieUuid).stateObj;
        flyPie.getSettings().set_string('menu-configuration', JSON.stringify([{
            id: 42, name: 'Window Controls', type: 'CustomMenu', icon: 'applications-system-symbolic',
            children: [{name: 'Above', type: 'DBusSignal', icon: 'go-up-symbolic', data: {id: 'window-wheel:above'}}],
        }]));
        bridgeSettings.set_boolean('replace-window-menu', true);
        const dismissWheel = () => new Promise((resolve, reject) => {
            Gio.DBus.session.call('org.gnome.Shell', '/org/gnome/shell/extensions/flypie',
                'org.gnome.Shell.Extensions.flypie', 'CancelMenu', null, new GLib.VariantType('(i)'),
                Gio.DBusCallFlags.NONE, 5000, null, (connection, result) => {
                    try {
                        resolve(connection.call_finish(result));
                    } catch (error) {
                        reject(error);
                    }
                });
        });
        for (const overview of [false, true]) {
            if (overview) {
                Main.overview.show();
                await until(() => Main.overview.visible && !Main.overview.animationInProgress, 'Overview reopened');
            }
            await openTaskMenu();
            await until(() => bridge._service._target === window && bridge._service._menuId === 42 &&
                !activeMenu() && window.minimized,
            `Fly-Pie replaces the window menu for the exact minimized task (${overview ? 'Overview' : 'desktop'})`);
            await dismissWheel();
            await until(() => !bridge._service._target, 'Fly-Pie menu dismissed');
        }
        await setEnabled(bridgeUuid, false);
        await openTaskMenu();
        await until(() => activeMenu()?.isOpen && window.minimized, 'Disabling Bridge restores the native task menu');
        await dismiss();
        await until(() => !activeMenu(), 'Restored native menu dismissed');
        Main.overview.hide();
        await until(() => !Main.overview.visible, 'Overview hidden after replacement checks');
        await setEnabled(bridgeUuid, true);
    }
}
