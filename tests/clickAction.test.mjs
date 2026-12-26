// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../appIcons.js', import.meta.url), 'utf8');
const enumSource = source.match(/const clickAction = Object\.freeze\(\{[\s\S]+?\}\);/)[0];
const activateSource = source.match(/^    _activate\(\{[\s\S]+?^    \}/m)[0];

function setup() {
    const calls = [];
    const local = {activate: () => assert.fail('Workspace is already active')};
    const remote = {
        activate: (...args) => calls.push(['switch', ...args]),
        activate_with_focus: () => assert.fail('Workspace switch requested explicit focus'),
    };
    const on = workspace => ({get_workspace: () => workspace});
    const settings = {clickAction: 13};
    const overview = {
        visible: false,
        hide: () => calls.push('hide'),
        toggle: () => calls.push('overview'),
    };
    const icon = vm.runInNewContext(`${enumSource}\n(new (class extends Parent {
        ${activateSource}
    })())`, {
        Parent: class {
            activate(button) {
                calls.push(['parent', button]);
            }
        },
        Clutter: {ModifierType: {SHIFT_MASK: 1, CONTROL_MASK: 4}},
        Docking: {DockManager: {settings}},
        Main: {overview, activateWindow: window => calls.push(['focus', window])},
        global: {workspace_manager: {get_active_workspace: () => local}, get_current_time: () => 100},
    });
    Object.assign(icon, {
        running: true,
        windows: [],
        getInterestingWindows() {
            return this.windows;
        },
        _urgentWindows: new Set(),
        _doubleClickGesture: {cancel: () => calls.push('cancel')},
        launchNewWindow: () => calls.push('launch'),
    });
    const click = (button = 1, modifiers = 0, clickCount = 1) => {
        calls.length = 0;
        icon._activate({button, modifiers, clickCount});
        return calls;
    };
    return {icon, settings, overview, click, local, remote, on};
}

test('successive clicks switch, focus the local target and open Overview', () => {
    const {icon, click, local, remote, on} = setup();
    const first = on(remote);
    icon.windows = [first];
    assert.deepEqual(click(), [['switch', 100]]);

    // Shell updates the target ordering and focus as each action takes effect.
    const localTarget = on(local);
    icon.windows = [localTarget, first];
    assert.deepEqual(click(1, 0, 2), [['focus', localTarget], 'hide']);
    icon.focused = true;
    assert.deepEqual(click(1, 0, 3), ['cancel', 'overview']);
});

test('Overview entry and the saved Focus or overview action activate the window directly', () => {
    const {icon, settings, overview, click, remote, on} = setup();
    const target = on(remote);
    icon.windows = [target];
    overview.visible = true;
    icon.focused = true;
    assert.deepEqual(click(), [['focus', target], 'hide']);
    overview.visible = false;
    settings.clickAction = 12;
    icon.focused = false;
    assert.deepEqual(click(), [['focus', target], 'hide']);
});

test('urgent windows retain priority, including when another window of the app is focused', () => {
    const {icon, click, local, remote, on} = setup();
    const target = on(remote);
    icon.focused = true;
    icon.windows = [target, on(local)];
    icon._urgentWindows.add(target);
    assert.deepEqual(click(), [['switch', 100]]);
    target.get_workspace = () => local;
    assert.deepEqual(click(), [['focus', target], 'hide']);
});

test('modified clicks can select the new action and Control still delegates to Shell', () => {
    const {icon, settings, click, remote, on} = setup();
    icon.windows = [on(remote)];
    settings.clickAction = 0;
    settings.shiftClickAction = settings.middleClickAction = settings.shiftMiddleClickAction = 13;
    assert.deepEqual(click(1, 1), [['switch', 100]]);
    assert.deepEqual(click(2, 0), [['switch', 100]]);
    assert.deepEqual(click(2, 1), [['switch', 100]]);
    assert.deepEqual(click(1, 4), [['parent', 1]]);
});

test('non-running and ineligible apps use the existing launch path', () => {
    const {icon, click} = setup();
    icon.running = false;
    assert.deepEqual(click(), ['launch', 'hide']);
    icon.running = true;
    assert.deepEqual(click(), ['launch', 'hide']);
});

test('a pending tooltip can outlive a launcher removed by a workspace switch', () => {
    const labelSource = source.match(/^export function itemShowLabel\(\) \{[\s\S]+?^\}/m)[0];
    const show = vm.runInNewContext(`(${labelSource.replace('export ', '')})`);
    assert.doesNotThrow(() => show.call({_labelText: 'Removed launcher', label: null}));
});
