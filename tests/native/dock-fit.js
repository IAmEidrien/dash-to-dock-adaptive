// SPDX-License-Identifier: MIT
/* global global */
/* eslint-disable no-await-in-loop */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const root = GLib.getenv('REVIEW_ROOT');
const uuid = 'dash-to-dock-adaptive@eidrien.local';
const appId = name => `org.eidrien.D2DReview${name}`;
const wait = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

export default class Probe extends Extension {
    enable() {
        this._run().catch(error => this._save(false, error));
    }

    disable() {}

    _save(pass, error) {
        GLib.file_set_contents(`${root}/result.json`, JSON.stringify({
            pass, shell: Config.PACKAGE_VERSION, checks: this._checks,
            geometry: this._geometry, error: error?.message, stack: error?.stack,
        }));
    }

    _check(ok, label) {
        if (!ok)
            throw new Error(label);
        this._checks.push(label);
    }

    async _until(label, predicate) {
        for (let i = 0; i < 120; i++) {
            const value = predicate();
            if (value)
                return value;
            await wait(50);
        }
        throw new Error(label);
    }

    async _run() {
        this._checks = [];
        this._geometry = [];
        await wait(2800);
        Main.overview.hide();
        await this._until('overview closes', () => !Main.overview.visible);

        const context = St.ThemeContext.get_for_stage(global.stage);
        const scale = Number(GLib.getenv('REVIEW_SCALE'));
        context.scale_factor = scale;
        const theme = Gio.File.new_for_path(`${root}/review-theme.css`);
        if (theme.query_exists(null))
            context.get_theme().load_stylesheet(theme);
        const path = `${root}/data/gnome-shell/extensions/${uuid}/schemas`;
        const defaultSource = Gio.SettingsSchemaSource.get_default();
        const source = Gio.SettingsSchemaSource.new_from_directory(path, defaultSource, false);
        const schema = source.lookup('org.gnome.shell.extensions.dash-to-dock', false);
        const settings = new Gio.Settings({settings_schema: schema});
        const side = Number(GLib.getenv('REVIEW_POSITION'));
        settings.set_enum('dock-position', side);
        settings.set_boolean('dock-fixed', true);
        settings.set_boolean('extend-height', false);
        settings.set_boolean('show-favorites', true);
        settings.set_boolean('show-running', true);
        settings.set_boolean('show-show-apps-button', true);
        settings.set_boolean('adaptive-apps-only-when-crowded', true);
        settings.set_boolean('icon-size-fixed', false);
        settings.set_int('dash-max-icon-size', 38);
        global.settings.set_strv('favorite-apps', ['First', 'Third', 'Fourth'].map(name => `${appId(name)}.desktop`));

        const manager = Main.extensionManager;
        manager.enableExtension(uuid);
        const info = await this._until('dock enabled', () => {
            const extension = manager.lookup(uuid);
            return extension?.state === 1 && extension;
        });
        const module = await import(info.dir.get_child('extension.js').get_uri());
        const dock = () => module.dockManager.mainDock?.dash;
        const client = Gio.Subprocess.new(['gjs', '-m', `${root}/client.js`, appId('Second')], 0);
        try {
            const dash = await this._until('four launchers present', () =>
                dock()?.getAppIcons().length === 4 && dock()._fit && dock());
            const horizontal = side % 2 === 0;
            this._check(dash._isHorizontal === horizontal && context.scale_factor === scale,
                'requested dock orientation and UI scale');
            const primary = actor => horizontal ? actor.get_preferred_width(-1)[1] : actor.get_preferred_height(-1)[1];
            const snapshot = (label, available) => {
                const adj = horizontal ? dash._scrollView.hadjustment : dash._scrollView.vadjustment;
                const range = adj.upper - adj.page_size;
                this._geometry.push({
                    label, available, ...dash._fit, natural: primary(dash._dashContainer),
                    range, showApps: dash._showAppsIcon.visible, separator: Boolean(dash._separator),
                });
                this._check(Math.abs(primary(dash._dashContainer) - dash._fit.length) < 2,
                    `${label} rendered natural length matches the planner`);
                this._check(dash._fit.scroll ? range > 0.5 : range < 1.5,
                    `${label} real scroll range matches the planner`);
            };
            const fit = async (label, available) => {
                dash.setMaxSize(horizontal ? available : -1, horizontal ? -1 : available);
                await wait(500);
                snapshot(label, available);
            };
            await fit('preferred layout', 780);
            this._check(dash._fit.size === 38 && !dash._fit.appsOnly && dash._separator,
                'complete preferred layout includes the separator');
            const full = dash._fit.length;
            await fit('secondary suppression', Math.ceil(full) - 2);
            this._check(dash._fit.size === 38 && dash._fit.appsOnly && !dash._showAppsIcon.visible,
                'secondary suppression precedes resizing');
            const primaryLength = dash._fit.length;
            await fit('icon shrink', Math.ceil(primaryLength) - 2);
            this._check(dash._fit.size < 38 && dash._fit.appsOnly && !dash._fit.scroll,
                'the permitted ladder removes overflow');
            await fit('scroll fallback', 52);
            this._check(dash._fit.size === 16 && dash._fit.scroll, 'scrolling occurs at the minimum icon size');
            await fit('icons restored', Math.ceil(primaryLength) + 2);
            this._check(dash._fit.size === 38 && dash._fit.appsOnly, 'icon size restores before secondary items');
            await fit('secondary restored', Math.ceil(full) + 10 * scale);
            this._check(dash._showAppsIcon.visible && !dash._fit.appsOnly, 'Show Applications returns');

            settings.set_boolean('show-show-apps-button', false);
            await fit('hidden Show Applications', Math.ceil(primaryLength) + 1);
            this._check(dash._fit.size === 38 && !dash._fit.scroll && !dash._showAppsIcon.visible,
                'a hidden Show Applications button consumes no space');

            settings.set_boolean('icon-size-fixed', true);
            await fit('fixed icon overflow', Math.floor(primaryLength) - 20);
            this._check(dash._fit.size === 38 && dash._fit.scroll, 'fixed icon size bypasses the ladder');

            settings.set_boolean('show-show-apps-button', true);
            settings.set_boolean('adaptive-apps-only-when-crowded', false);
            await fit('prioritization disabled', Math.ceil(primaryLength) + 1);
            this._check(dash._fit.scroll && dash._showAppsIcon.visible, 'prioritization opt-out keeps secondary items');

            global.settings.set_strv('favorite-apps', [`${appId('First')}.desktop`]);
            await this._until('roster changes settle', () => dash.getAppIcons().length === 2 && !dash._fit.scroll);
            await wait(350);
            snapshot('fewer launchers', Math.ceil(primaryLength) + 1);

            settings.set_enum('running-indicator-style', 5);
            await fit('ordinary launcher width', 780);
            this._check(dash._fit.width === 100, 'default width preserves the ordinary layout');
            const normal = dash._fit.length;
            const button = dash.getAppIcons()[0];
            const axis = horizontal ? 0 : 1;
            const ordinaryButton = button.get_transformed_size()[axis];
            const ordinaryShowApps = dash.showAppsButton.get_transformed_size()[axis];
            const ordinaryIcon = button.icon.icon.get_transformed_size();
            const running = dash.getAppIcons().find(icon => icon.running);
            const indicator = running._indicator._running._area;
            const indicatorSize = indicator.get_size();
            this._check(indicatorSize.every(size => size > 0), 'ordinary running indicator renders');
            settings.set_int('preferred-launcher-width', 200);
            await this._until('width setting applies to the live dock', () => dash._fit.width === 200);
            await wait(250);
            snapshot('preferred launcher width', 780);
            const buttonSpan = button.get_transformed_size()[axis];
            const icon = button.icon.icon;
            const centered = Math.abs(button.get_transformed_position()[axis] + buttonSpan / 2 -
                icon.get_transformed_position()[axis] - icon.get_transformed_size()[axis] / 2);
            this._check(Math.abs(buttonSpan - 2 * ordinaryButton) <= 2 * scale &&
                icon.get_transformed_size().every((size, index) => Math.abs(size - ordinaryIcon[index]) < 1),
            'the hitbox expands without changing the icon texture');
            const visualSpan = button.icon.get_transformed_size()[axis];
            this._geometry.at(-1).launcher = {ordinaryButton, buttonSpan, centered, visualSpan, icon: ordinaryIcon};
            this._check(centered <= 2 * scale && Math.abs(visualSpan - buttonSpan) < 20 * scale,
                'the visual tile expands around a centered icon');
            const indicatorBox = indicator.get_allocation_box();
            const indicatorStart = horizontal ? indicatorBox.x1 : indicatorBox.y1;
            const visualSize = running._iconContainer.get_size()[axis];
            const indicatorSpan = indicator.get_size()[axis];
            this._check(indicator.get_size().every((size, index) => Math.abs(size - indicatorSize[index]) < 1) &&
                Math.abs(indicatorStart + indicatorSpan / 2 - visualSize / 2) < 2 * scale,
            'running indicator size and alignment follow the square icon');
            this._check(Math.abs(dash.showAppsButton.get_transformed_size()[axis] - ordinaryShowApps) < 1,
                'Show Applications keeps its original width');
            const stretched = dash._fit.length;
            await fit('partial launcher width', Math.floor((normal + stretched) / 2));
            this._check(dash._fit.width > 100 && dash._fit.width < 200 && dash._fit.size === 38 &&
                !dash._fit.appsOnly && !dash._fit.scroll, 'space is recovered before size or visibility changes');
            settings.set_boolean('adaptive-apps-only-when-crowded', true);
            await fit('width sacrificed before suppressing items', Math.ceil(normal) - 2);
            this._check(dash._fit.width === 100 && dash._fit.appsOnly && dash._fit.size === 38,
                'secondary items are hidden only after all extra width is lost');
            await fit('launcher width restored', 780);
            this._check(dash._fit.width === 200 && !dash._fit.appsOnly, 'full layout restores before extra width');
        } finally {
            client.force_exit();
        }
        manager.disableExtension(uuid);
        this._save(true);
    }
}
