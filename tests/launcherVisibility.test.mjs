import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
const {minimizedWindowsRepresented, visibleApp, visibleWindow} = await import(`data:text/javascript,${encodeURIComponent(readFileSync(new URL('../launcherVisibility.js', import.meta.url), 'utf8'))}`);
const window = values => ({get_transient_for: () => null, is_fullscreen: () => false,
    get_tile_match: () => null, maximized_horizontally: false, maximized_vertically: false, ...values});
test('floating filtering preserves fullscreen, maximized and tiled windows', () => {
    const settings = {hideFloatingWindows: true};
    assert.equal(visibleWindow(window(), settings), false);
    for (const values of [{is_fullscreen: () => true}, {maximized_horizontally: true},
        {maximized_vertically: true}, {get_tile_match: () => ({})}])
        assert.equal(visibleWindow(window(values), settings), true);
    assert.equal(visibleWindow(window(), {}), true);
});
test('transient filtering is independent and app IDs are exact', () => {
    assert.equal(visibleWindow(window({get_transient_for: () => ({})}), {hideTransientWindows: true}), false);
    assert.equal(visibleApp({get_id: () => 'a.desktop'}, {hiddenApplications: ['a.desktop']}), false);
    assert.equal(visibleApp({get_id: () => 'ab.desktop'}, {hiddenApplications: ['a.desktop']}), true);
});
test('hiding requires a nonempty set of minimized windows with exact task coverage', () => {
    const first = {minimized: true};
    const second = {minimized: true};
    const all = new Set([first, second]);
    assert.equal(minimizedWindowsRepresented([], all), false);
    assert.equal(minimizedWindowsRepresented([first, second], new Set([first])), false);
    assert.equal(minimizedWindowsRepresented([first, second], all), true);
    second.minimized = false;
    assert.equal(minimizedWindowsRepresented([first, second], all), false);
});

const workspaceWindow = (home, sticky = false) => window({
    minimized: true,
    located_on_workspace: workspace => sticky || workspace === home,
});

test('empty activation targets and an unavailable peer have different workspace behavior', () => {
    const active = {};
    const inactive = workspaceWindow({});
    const empty = new Set();
    assert.equal(minimizedWindowsRepresented([inactive], null, active), false);
    assert.equal(minimizedWindowsRepresented([], empty, active), false);
    assert.equal(minimizedWindowsRepresented([inactive], empty, active), true);
    assert.equal(minimizedWindowsRepresented([inactive], empty), false);
    assert.equal(minimizedWindowsRepresented([workspaceWindow(active)], empty, active), false);
});

test('workspace filtering exempts only minimized windows outside the active workspace', () => {
    const active = {};
    const local = workspaceWindow(active);
    const away = workspaceWindow({});
    const sticky = workspaceWindow({}, true);
    const covered = new Set([local]);
    assert.equal(minimizedWindowsRepresented([local, away], covered, active), true);
    assert.equal(minimizedWindowsRepresented([local, away], covered), false);
    assert.equal(minimizedWindowsRepresented([local, away, sticky], covered, active), false);
    covered.add(sticky);
    assert.equal(minimizedWindowsRepresented([local, away, sticky], covered, active), true);
    away.minimized = false;
    assert.equal(minimizedWindowsRepresented([local, away, sticky], covered, active), false);
    away.minimized = true;
    local.minimized = false;
    assert.equal(minimizedWindowsRepresented([local, away, sticky], covered, active), false);
});
