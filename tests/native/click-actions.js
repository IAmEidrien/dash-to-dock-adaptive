// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: MIT
/* global global */
/* eslint-disable no-await-in-loop */
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const root = GLib.getenv('REVIEW_ROOT');
const uuid = 'dash-to-dock-adaptive@eidrien.local';
const orderUuid = 'adaptive-workspace-order@eidrien.local';
const prefix = 'org.eidrien.D2DReview';
const wait = ms => new Promise(resolve => GLib.timeout_add(0, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

export default class ClickActionProbe extends Extension {
    enable() {
        this.run().catch(error => GLib.file_set_contents(`${root}/result.json`,
            JSON.stringify({error: String(error), stack: error.stack})));
    }

    disable() {}

    async run() {
        const checks = [];
        const check = (condition, label) => {
            if (!condition)
                throw Error(label);
            checks.push(label);
            GLib.file_set_contents(`${root}/progress.json`, JSON.stringify(checks));
        };
        const until = async (condition, label) => {
            for (let i = 0; i < 100 && !condition(); i++)
                await wait(60);
            check(condition(), label);
        };
        const manager = Main.extensionManager;
        const enabled = id => manager.lookup(id)?.state === 1;
        const enable = async id => {
            manager.enableExtension(id);
            await until(() => enabled(id), `${id} enabled`);
        };

        await until(() => !Main.layoutManager._startingUp, 'Shell started');
        new Gio.Settings({schema_id: 'org.gnome.desktop.interface'}).set_boolean('enable-animations', false);
        const extras = JSON.parse(GLib.getenv('REVIEW_EXTENSIONS'));
        // Hold workspace positions during the focus assertions. Exercise live ordering below.
        for (const id of extras) {
            await enable(id);
            if (id === orderUuid)
                manager.lookup(id).stateObj.getSettings().set_boolean('paused', true);
        }
        await enable(uuid);
        Main.overview.hide();
        const info = manager.lookup(uuid);
        const dock = await import(Gio.File.new_for_path(`${info.path}/extension.js`).get_uri());
        const settings = info.stateObj.getSettings('org.gnome.shell.extensions.dash-to-dock');
        settings.set_boolean('focus-overview-app-on-hover', false);
        const firstIcon = () => dock.dockManager.mainDock.dash.getAppIcons()
            .find(icon => icon.app.get_id() === `${prefix}First.desktop`);
        const wm = global.workspace_manager;
        const source = wm.get_workspace_by_index(0);
        const destination = wm.get_workspace_by_index(1);
        const active = () => wm.get_active_workspace();
        const overview = () => Main.overview.visibleTarget;
        const now = () => global.get_current_time();
        const focus = () => global.display.focus_window;
        const pointer = Clutter.get_default_backend().get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        const pointAtIcon = async () => {
            for (let i = 0; i < 60; i++) {
                const icon = firstIcon();
                if (icon?.mapped) {
                    const [x, y] = icon.get_transformed_position();
                    const [w, h] = icon.get_transformed_size();
                    const px = x + w / 2;
                    const py = y + h / 2;
                    const picked = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, px, py);
                    if (picked && icon.contains(picked)) {
                        const [cursorX, cursorY] = global.get_pointer();
                        if (Math.abs(cursorX - px) < 2 && Math.abs(cursorY - py) < 2)
                            return;
                        pointer.notify_absolute_motion(GLib.get_monotonic_time(), px, py);
                        await wait(40);
                    }
                }
                await wait(50);
            }
            throw Error('First launcher could not be picked');
        };
        const click = async (button = 1, rapid = false) => {
            while (Main.overview.animationInProgress)
                await wait(40);
            await pointAtIcon();
            pointer.notify_button(GLib.get_monotonic_time(), button, Clutter.ButtonState.PRESSED);
            await wait(rapid ? 32 : 90);
            pointer.notify_button(GLib.get_monotonic_time(), button, Clutter.ButtonState.RELEASED);
            await wait(rapid ? 40 : 220);
        };
        const findWindow = title => global.get_window_actors().map(actor => actor.meta_window)
            .find(window => window.title === title);
        const launch = async (name, title) => {
            Gio.Subprocess.new(['gjs', '-m', `${root}/client.js`, `${prefix}${name}`, title], 0);
            await until(() => findWindow(title)?.get_frame_rect().width > 0, `${title} mapped`);
            return findWindow(title);
        };
        const activate = window => Main.activateWindow(window);
        const changeWorkspace = async workspace => {
            workspace.activate(now());
            await until(() => active() === workspace, 'Requested workspace active');
            await wait(160);
        };

        check(settings.get_string('click-action') === 'switch-focus-or-overview' &&
            settings.get_user_value('click-action') === null, 'Fresh primary action uses schema default');
        await wait(750);
        await click();
        await until(() => findWindow(`${prefix}First`), 'Primary click launched the favorite');
        const first = findWindow(`${prefix}First`);
        check(first.get_client_type() === Meta.WindowClientType.WAYLAND, 'Client uses Wayland');
        first.change_workspace(destination);
        await changeWorkspace(source);
        await click();
        await until(() => active() === destination && focus() === first && !overview(),
            'Mutter naturally focused the single window on the destination');

        const second = await launch('Second', 'Second window');
        second.change_workspace(destination);
        activate(second);
        await until(() => focus() === second, 'Second window owns destination focus');
        await changeWorkspace(source);
        await click();
        await until(() => active() === destination, 'Click switched to the shared workspace');
        check(focus() === second && !overview(), 'First click preserved the second window focus');
        await click();
        await until(() => focus() === first && !overview(), 'Second click focused the target');
        await click();
        await until(overview, 'Third click opened Overview');
        await wait(400);
        await click();
        await until(() => focus() === first && !overview(), 'Click in Overview focused the window and closed Overview');

        activate(second);
        await changeWorkspace(source);
        await click(1, true);
        await until(() => active() === destination && focus() === second, 'Rapid click one switched only');
        await click(1, true);
        await until(() => focus() === first && !overview(), 'Rapid click two focused');
        await click(1, true);
        await until(overview, 'Rapid click three opened Overview');
        Main.overview.hide();

        first.minimize();
        activate(second);
        await changeWorkspace(source);
        await click();
        check(active() === destination && focus() === second && first.minimized,
            'Workspace switch kept the target minimized and preserved focus');
        await click();
        await until(() => !first.minimized && focus() === first, 'Local click restored the minimized window');

        first.make_fullscreen();
        await until(() => first.fullscreen, 'Target fullscreen');
        await changeWorkspace(source);
        await click();
        check(active() === destination && first.fullscreen, 'Fullscreen target did not prevent workspace switch');
        first.unmake_fullscreen();
        await until(() => !first.fullscreen, 'Target left fullscreen');
        first.stick();
        await changeWorkspace(source);
        await click();
        check(active() === source && first.is_on_all_workspaces(), 'Sticky target stayed on the active workspace');
        first.unstick();
        Main.overview.hide();
        first.change_workspace(destination);

        await changeWorkspace(source);
        const sibling = await launch('First', 'First sibling');
        sibling.change_workspace(source);
        activate(first);
        await changeWorkspace(source);
        await click();
        check(active() === source && (focus() === sibling || overview()), 'Local sibling took priority over a remote window');
        Main.overview.hide();
        sibling.delete(now());
        await until(() => !findWindow('First sibling'), 'Local sibling closed');

        settings.set_boolean('isolate-workspaces', true);
        await until(() => firstIcon() && !firstIcon().running, 'Workspace isolation excluded the remote window');
        settings.set_boolean('workspace-agnostic-urgent-windows', true);
        first.set_demands_attention();
        await until(() => firstIcon()?.urgent, 'Remote urgency was eligible with workspace isolation');
        activate(second);
        await changeWorkspace(source);
        await click();
        check(active() === destination && focus() === second, 'Remote urgent click switched without explicitly focusing');
        await click();
        await until(() => focus() === first, 'Local urgent click focused the urgent window');
        settings.set_boolean('isolate-workspaces', false);

        if (Main.layoutManager.monitors.length > 1) {
            const otherMonitor = Main.layoutManager.monitors.find(monitor =>
                monitor.index !== Main.layoutManager.primaryIndex).index;
            settings.set_boolean('isolate-monitors', true);
            first.move_to_monitor(otherMonitor);
            await until(() => firstIcon() && !firstIcon().running, 'Monitor isolation excluded the other monitor window');
            first.move_to_monitor(Main.layoutManager.primaryIndex);
            await until(() => firstIcon()?.running, 'Moving back restored click eligibility');
            settings.set_boolean('isolate-monitors', false);
        }

        activate(second);
        settings.set_string('middle-click-action', 'switch-focus-or-overview');
        await changeWorkspace(source);
        await click(2);
        check(active() === destination && focus() === second, 'Configured middle click switched only');

        const keyboard = Clutter.get_default_backend().get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        for (const [key, button] of [['shift-click-action', 1], ['shift-middle-click-action', 2]]) {
            settings.set_string(key, 'switch-focus-or-overview');
            await changeWorkspace(source);
            keyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Shift_L, Clutter.KeyState.PRESSED);
            try {
                await until(() => global.get_pointer()[2] & Clutter.ModifierType.SHIFT_MASK,
                    'Virtual keyboard held Shift');
                await click(button);
                await until(() => active() === destination && focus() === second, `${key} switched only`);
            } finally {
                keyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Shift_L, Clutter.KeyState.RELEASED);
            }
            await until(() => !(global.get_pointer()[2] & Clutter.ModifierType.SHIFT_MASK), 'Shift released');
        }

        await changeWorkspace(source);
        Main.overview.show();
        await until(overview, 'Overview opened on source workspace');
        await wait(400);
        await click();
        await until(() => active() === destination && focus() === first && !overview(),
            'Click from Overview explicitly focused a window on another workspace');

        settings.set_string('click-action', 'focus-or-overview');
        activate(second);
        await changeWorkspace(source);
        await click();
        await until(() => active() === destination && focus() === first, 'Saved legacy action still switched and focused');
        settings.reset('click-action');

        await changeWorkspace(source);
        pointer.notify_absolute_motion(GLib.get_monotonic_time(), 300, 300);
        Main.overview.show();
        settings.set_int('focus-overview-app-hover-delay', 0);
        settings.set_boolean('focus-overview-app-on-hover', true);
        await wait(300);
        await pointAtIcon();
        await until(() => active() === destination && overview(), 'Overview dock hover switched and kept Overview open');
        settings.set_boolean('focus-overview-app-on-hover', false);
        Main.overview.hide();

        const beforeScroll = active();
        settings.set_string('scroll-action', 'switch-workspace');
        await wait(250);
        await pointAtIcon();
        pointer.notify_discrete_scroll(GLib.get_monotonic_time(),
            beforeScroll.index() === 0 ? Clutter.ScrollDirection.DOWN : Clutter.ScrollDirection.UP,
            Clutter.ScrollSource.WHEEL);
        await until(() => active() !== beforeScroll, 'Dock scroll still switched workspaces');
        settings.reset('scroll-action');

        if (extras.includes(orderUuid)) {
            const order = manager.lookup(orderUuid).stateObj.getSettings();
            order.set_boolean('paused', false);
            await until(() => source.index() > destination.index(), 'Adaptive Workspace Order reordered occupied workspace');
        } else {
            wm.reorder_workspace(destination, 0);
            check(destination.index() === 0, 'Mutter reordered the destination workspace');
        }
        activate(second);
        await changeWorkspace(source);
        await click();
        check(active() === destination && focus() === second, 'Click followed workspace identity after reordering');
        const dockActor = dock.dockManager.mainDock;
        let dockDestroyed = false;
        dockActor.connect('destroy', () => (dockDestroyed = true));
        manager.disableExtension(uuid);
        await until(() => !enabled(uuid) && !dock.dockManager, 'Disabling released the dock manager');
        check(dockDestroyed, 'Old dock actor destroyed');
        await enable(uuid);
        await until(() => firstIcon()?.mapped, 'Launcher restored on re-enable');
        check(extras.every(enabled), 'Companion extensions stayed enabled');
        GLib.file_set_contents(`${root}/result.json`,
            JSON.stringify({pass: true, shell: Config.PACKAGE_VERSION, extras, checks}, null, 2));
    }
}
