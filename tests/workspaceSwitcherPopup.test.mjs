// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {URL} from 'node:url';
import vm from 'node:vm';

const docking = readFileSync(new URL('../docking.js', import.meta.url), 'utf8');
const utils = readFileSync(new URL('../utils.js', import.meta.url), 'utf8');
const scrollMethod = docking.slice(docking.indexOf('    _optionalScrollWorkspaceSwitch() {'),
    docking.indexOf('    activateApp(appIndex)'));
const destroyMethod = docking.slice(docking.indexOf('    _onDestroy() {'),
    docking.indexOf('    _prepareStartupAnimation() {'));
const handlers = utils.slice(utils.indexOf('export const SignalsHandlerFlags'),
    utils.indexOf('export class InjectionsHandler')).replace(/^export /gm, '');
const GlobalSignalsHandler = vm.runInNewContext(`${handlers}\nGlobalSignalsHandler;`, {
    Function,
    GObject: {Object: class {}},
});

class Actor {
    _signals = new Map();
    _signalId = 0;
    destroyed = false;

    connect(name, fn) {
        const id = ++this._signalId;
        this._signals.set(id, {name, fn});
        return id;
    }

    disconnect(id) {
        this._signals.delete(id);
    }

    emit(name, ...args) {
        for (const [id, signal] of [...this._signals]) {
            if (signal.name === name && this._signals.has(id))
                signal.fn(this, ...args);
        }
    }

    destroy() {
        this.destroyed = true;
        this.emit('destroy');
        this._signals.clear();
    }
}

class Popup extends Actor {
    displayed = [];

    display(index) {
        assert.equal(this.destroyed, false);
        this.displayed.push(index);
    }
}

function setup() {
    const wm = {_workspaceSwitcherPopup: null, actionMoveWorkspace() {}};
    const workspace = {get_neighbor: () => workspace, index: () => 2};
    const settings = {scrollAction: 1, workspaceScrollDelay: 0};
    const pending = new Map();
    let timeoutId = 0;
    const Dock = vm.runInNewContext(`(class extends Actor {${scrollMethod}\n${destroyMethod}})`, {
        Actor,
        Main: {wm, overview: {visible: false}},
        WorkspaceSwitcherPopup: {WorkspaceSwitcherPopup: Popup},
        global: {workspace_manager: {layout_columns: 2, layout_rows: 1,
            get_active_workspace: () => workspace}},
        Clutter: {ScrollDirection: {UP: 1, DOWN: 2, SMOOTH: 3}},
        Meta: {MotionDirection: {UP: 1, DOWN: 2, LEFT: 3, RIGHT: 4}},
        DockManager: {settings},
        Labels: {WORKSPACE_SWITCH_SCROLL: Symbol('scroll')},
        scrollAction: {SWITCH_WORKSPACE: 1},
        GLib: {
            timeout_add(_priority, _delay, callback) {
                pending.set(++timeoutId, callback);
                return timeoutId;
            },
            source_remove(id) {
                pending.delete(id);
            },
        },
    });
    const enableDock = () => {
        const noop = () => {};
        const disposable = {destroy: noop};
        const dock = Object.assign(new Dock(), {
            _box: new Actor(),
            _fileDragFocus: disposable,
            _themeManager: disposable,
            _intellihide: disposable,
            dash: {prepareDestroy: noop, destroy: noop},
            _removeBarrier: noop,
            _removeDockWatch: noop,
            _cancelDockDwell: noop,
        });
        dock._signalsHandler = new GlobalSignalsHandler(dock);
        dock._optionalScrollWorkspaceSwitch();
        dock.connect('destroy', dock._onDestroy.bind(dock));
        return dock;
    };

    let trackerBlocked = false;
    // Model the two caller contracts. GNOME 46 and 50 accept either empty value.
    const showFromCaller = native => {
        if (wm._workspaceSwitcherPopup === null ||
            (native && wm._workspaceSwitcherPopup === undefined)) {
            const popup = new Popup();
            wm._workspaceSwitcherPopup = popup;
            trackerBlocked = native;
            popup.connect('destroy', () => {
                trackerBlocked = false;
                wm._workspaceSwitcherPopup = null;
            });
        }
        wm._workspaceSwitcherPopup.display(workspace.index());
        return wm._workspaceSwitcherPopup;
    };

    return {
        wm, settings, pending, enableDock,
        scroll: dock => dock._box.emit('scroll-event', {get_scroll_direction: () => 2}),
        hotcorner: () => showFromCaller(false),
        keyboard: () => showFromCaller(true),
        trackerBlocked: () => trackerBlocked,
    };
}

test('hotcorner and dock share an active popup and recreate it after dismissal', () => {
    const {wm, enableDock, scroll, hotcorner} = setup();
    const dock = enableDock();

    const first = hotcorner();
    scroll(dock);
    assert.equal(wm._workspaceSwitcherPopup, first);
    assert.deepEqual(first.displayed, [2, 2]);
    first.destroy();

    scroll(dock);
    scroll(dock);
    const dockPopup = wm._workspaceSwitcherPopup;
    assert.equal(dockPopup.reactive, false);
    assert.deepEqual(dockPopup.displayed, [2, 2]);
    dockPopup.destroy();
    assert.equal(wm._workspaceSwitcherPopup, null);
    assert.equal(dock._workspaceSwitcherPopup, undefined);
    assert.notEqual(hotcorner(), dockPopup);
    wm._workspaceSwitcherPopup.destroy();
    dock.destroy();
});

test('native keyboard switching recovers a legacy empty slot and releases its tracker', () => {
    const {wm, enableDock, scroll, hotcorner, keyboard, trackerBlocked} = setup();
    const dock = enableDock();

    delete wm._workspaceSwitcherPopup; // Simulate dismissal in an older dock.
    assert.throws(hotcorner, TypeError);
    const nativePopup = keyboard();
    assert.equal(trackerBlocked(), true);
    scroll(dock);
    assert.equal(hotcorner(), nativePopup);
    assert.deepEqual(nativePopup.displayed, [2, 2, 2]);
    nativePopup.destroy();
    assert.equal(trackerBlocked(), false);
    assert.equal(wm._workspaceSwitcherPopup, null);
    hotcorner().destroy();

    scroll(dock);
    wm._workspaceSwitcherPopup.destroy();
    hotcorner().destroy(); // Dock dismissal no longer requires keyboard recovery.
    dock.destroy();
});

test('disabling the dock clears its popup and pending scroll delay', () => {
    const {wm, settings, pending, enableDock, scroll, hotcorner} = setup();
    settings.workspaceScrollDelay = 80;
    let dock = enableDock();
    scroll(dock);
    scroll(dock);
    const first = wm._workspaceSwitcherPopup;
    assert.deepEqual(first.displayed, [2]);
    assert.equal(pending.size, 1);

    dock.destroy();
    assert.equal(first.destroyed, true);
    assert.equal(wm._workspaceSwitcherPopup, null);
    assert.equal(pending.size, 0);

    dock = enableDock();
    scroll(dock);
    assert.notEqual(wm._workspaceSwitcherPopup, first);
    assert.deepEqual(wm._workspaceSwitcherPopup.displayed, [2]);
    dock.destroy();
    hotcorner().destroy();
});

test('dock teardown preserves another caller’s popup', () => {
    const {wm, enableDock, scroll, hotcorner, keyboard, trackerBlocked} = setup();
    const dock = enableDock();
    scroll(dock);
    const dockPopup = wm._workspaceSwitcherPopup;
    wm._workspaceSwitcherPopup = null;
    const nativePopup = keyboard();

    dock.destroy();
    assert.equal(dockPopup.destroyed, true);
    assert.equal(nativePopup.destroyed, false);
    assert.equal(wm._workspaceSwitcherPopup, nativePopup);
    assert.equal(hotcorner(), nativePopup);
    assert.equal(trackerBlocked(), true);
    nativePopup.destroy();
    assert.equal(trackerBlocked(), false);
    assert.equal(wm._workspaceSwitcherPopup, null);
});
