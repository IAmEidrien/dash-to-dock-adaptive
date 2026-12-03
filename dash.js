// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
import {launcherExtraLength, planDockFit} from './dockFit.js';
import {visibleApp} from './launcherVisibility.js';
import {DockActivityMode} from './activityIndicator.js';

import {
    Clutter,
    Gio,
    GLib,
    Meta,
    GObject,
    Shell,
    St,
} from './dependencies/gi.js';

import {
    AppFavorites,
    Dash,
    DND,
    Main,
} from './dependencies/shell/ui.js';

import {
    Config,
    Util,
} from './dependencies/shell/misc.js';

import {
    AppIcons,
    Docking,
    Theming,
    Utils,
} from './imports.js';

// module "Dash" did not export DASH_ANIMATION_TIME in old versions
// so we just define it like it is defined in Dash;
// taken from https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/main/js/ui/dash.js
const DASH_ANIMATION_TIME = Dash.DASH_ANIMATION_TIME ?? 200;
const DASH_VISIBILITY_TIMEOUT = 3;

const Labels = Object.freeze({
    SHOW_MOUNTS: Symbol('show-mounts'),
    FIRST_LAST_CHILD_WORKAROUND: Symbol('first-last-child-workaround'),
    ADAPTIVE_WORKSPACES: Symbol('adaptive-workspaces'),
});

/**
 * Extend DashItemContainer
 *
 * - set label position based on dash orientation
 *
 */
const DockDashItemContainer = GObject.registerClass(
class DockDashItemContainer extends Dash.DashItemContainer {
    _init(position) {
        super._init();

        if (position === St.Side.TOP || position === St.Side.BOTTOM)
            this.xExpand = false;
        else
            this.yExpand = false;

        this.label?.add_style_class_name(Theming.PositionStyleClass[position]);
        if (Docking.DockManager.settings.customThemeShrink)
            this.label?.add_style_class_name('shrink');
    }

    showLabel() {
        if (Docking.DockManager.settings.hideTooltip) {
            this.label.hide();
            return;
        }
        if (!this.child?._activityTooltipOwner)
            AppIcons.itemShowLabel.call(this);
    }

    // we override the method show taken from:
    // https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/main/js/ui/dash.js
    // in order to apply a little modification at the end of the animation
    // which makes sure that the icon background is not blurry
    show(animate) {
        if (this.child == null)
            return;

        this.ease({
            scale_x: 1,
            scale_y: 1,
            opacity: 255,
            duration: animate ? DASH_ANIMATION_TIME : 0,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                // when the animation is ended, we simulate
                // a hover to gain back focus and unblur the
                // background
                this.set_hover(true);
            },
        });
    }
});

const DockDashIconsVerticalLayout = GObject.registerClass(
    class DockDashIconsVerticalLayout extends Clutter.BoxLayout {
        _init() {
            super._init({
                orientation: Clutter.Orientation.VERTICAL,
            });
        }

        vfunc_get_preferred_height(container, forWidth) {
            const [natHeight] = super.vfunc_get_preferred_height(container, forWidth);
            return [natHeight, 0];
        }
    });


const baseIconSizes = [16, 22, 24, 32, 48, 64, 96, 128];

/**
 * This class is a fork of the upstream dash class (ui.dash.js)
 *
 * Summary of changes:
 * - disconnect global signals adding a destroy method;
 * - play animations even when not in overview mode
 * - set a maximum icon size
 * - show running and/or favorite applications
 * - hide showApps label when the custom menu is shown.
 * - add scrollview
 *   ensure actor is visible on keyfocus inseid the scrollview
 * - add 128px icon size, might be useful for hidpi display
 * - sync minimization application target position.
 * - keep running apps ordered.
 */
export const DockDash = GObject.registerClass({
    Properties: {
        'requires-visibility': GObject.ParamSpec.boolean(
            'requires-visibility', 'requires-visibility', 'requires-visibility',
            GObject.ParamFlags.READWRITE,
            false),
        'max-width': GObject.ParamSpec.int(
            'max-width', 'max-width', 'max-width',
            GObject.ParamFlags.READWRITE,
            -1, GLib.MAXINT32, -1),
        'max-height': GObject.ParamSpec.int(
            'max-height', 'max-height', 'max-height',
            GObject.ParamFlags.READWRITE,
            -1, GLib.MAXINT32, -1),
    },
    Signals: {
        'menu-opened': {},
        'menu-closed': {},
        'icon-size-changed': {},
    },
}, class DockDash extends St.Widget {
    _init(monitorIndex) {
        // Initialize icon variables and size
        super._init({
            name: 'dash',
            offscreen_redirect: Clutter.OffscreenRedirect.ALWAYS,
            layout_manager: new Clutter.BinLayout(),
        });

        this._maxWidth = -1;
        this._maxHeight = -1;
        this.iconSize = Docking.DockManager.settings.dashMaxIconSize;
        this._availableIconSizes = baseIconSizes;
        this._shownInitially = false;
        this._initializeIconSize(this.iconSize);
        this._signalsHandler = new Utils.GlobalSignalsHandler(this);
        this.activityMode = new DockActivityMode(Docking.DockManager.settings, this);

        this._separator = null;

        this._monitorIndex = monitorIndex;
        this._position = Utils.getPosition();
        this._isHorizontal = (this._position === St.Side.TOP) ||
                               (this._position === St.Side.BOTTOM);

        this._dragPlaceholder = null;
        this._dragPlaceholderPos = -1;
        this._animatingPlaceholdersCount = 0;
        this._showLabelTimeoutId = 0;
        this._resetHoverTimeoutId = 0;
        this._labelShowing = false;

        // Adaptive 3: when the full requested dock would overflow, secondary
        // items can be temporarily suppressed so applications get first claim
        // on the available space. This is presentation state only; the user's
        // Show Applications / Trash / Mounts preferences remain untouched.
        this._adaptiveAppsOnlyMode = false;
        this._fit = null;

        this._dashContainer = new St.BoxLayout({
            name: 'dashtodockDashContainer',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            y_expand: this._isHorizontal,
            x_expand: !this._isHorizontal,
        });

        this._scrollView = new St.ScrollView({
            name: 'dashtodockDashScrollview',
            hscrollbar_policy: this._isHorizontal ? St.PolicyType.EXTERNAL : St.PolicyType.NEVER,
            vscrollbar_policy: this._isHorizontal ?  St.PolicyType.NEVER : St.PolicyType.EXTERNAL,
            x_expand: this._isHorizontal,
            y_expand: !this._isHorizontal,
            enable_mouse_scrolling: false,
        });

        this._scrollView.connect('scroll-event', this._onScrollEvent.bind(this));

        this._boxContainer = new St.BoxLayout({
            name: 'dashtodockBoxContainer',
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._boxContainer.add_style_class_name(Theming.PositionStyleClass[this._position]);

        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        this._box = new St.BoxLayout({
            clip_to_allocation: false,
            ...!this._isHorizontal ? {layout_manager: new DockDashIconsVerticalLayout()} : {},
            x_align: rtl ? Clutter.ActorAlign.END : Clutter.ActorAlign.START,
            y_align: this._isHorizontal ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START,
            y_expand: !this._isHorizontal,
            x_expand: this._isHorizontal,
        });

        if (this._dashContainer.orientation !== undefined) {
            this._dashContainer.orientation =
                this._boxContainer.orientation =
                this._box.orientation = this._isHorizontal
                    ? Clutter.Orientation.HORIZONTAL
                    : Clutter.Orientation.VERTICAL;
        } else {
            this._dashContainer.vertical =
                this._boxContainer.vertical =
                this._box.vertical = !this._isHorizontal;
        }

        this._box._delegate = this;
        this._boxContainer.add_child(this._box);
        Utils.addActor(this._scrollView, this._boxContainer);
        this._dashContainer.add_child(this._scrollView);

        this._showAppsIcon = new AppIcons.DockShowAppsIcon(this._position);
        this._showAppsIcon.show(false);
        this._showAppsIcon.icon.setIconSize(this.iconSize);
        this._showAppsIcon.x_expand = false;
        this._showAppsIcon.y_expand = false;
        this.showAppsButton.connect('notify::hover', a => {
            if (this._showAppsIcon.get_parent() === this._boxContainer)
                this._ensureItemVisibility(a);
        });
        if (!this._isHorizontal)
            this._showAppsIcon.y_align = Clutter.ActorAlign.START;
        this._hookUpLabel(this._showAppsIcon);
        this._showAppsIcon.connect('menu-state-changed', (_icon, opened) => {
            this._itemMenuStateChanged(this._showAppsIcon, opened);
        });
        this.updateShowAppsButton();

        this._background = new St.Widget({
            style_class: 'dash-background',
            y_expand: this._isHorizontal,
            x_expand: !this._isHorizontal,
        });

        const sizerBox = new Clutter.Actor();
        sizerBox.add_constraint(new Clutter.BindConstraint({
            source: this._isHorizontal ? this._showAppsIcon.icon : this._dashContainer,
            coordinate: Clutter.BindCoordinate.HEIGHT,
        }));
        sizerBox.add_constraint(new Clutter.BindConstraint({
            source: this._isHorizontal ? this._dashContainer : this._showAppsIcon.icon,
            coordinate: Clutter.BindCoordinate.WIDTH,
        }));
        this._background.add_child(sizerBox);

        this.add_child(this._background);
        this.add_child(this._dashContainer);

        // Own the source: a failed callback in Shell 46's shared deferred queue
        // can strand all subsequent work, even while icon indicators stay live.
        this._box.connect('notify::mapped', () => {
            if (this._box.mapped)
                this._queueRedisplay();
        });
        this._signalsHandler.add(St.ThemeContext.get_for_stage(global.stage),
            'changed', this._queueRedisplay.bind(this));
        this._queueRedisplay();

        this._shellSettings = new Gio.Settings({
            schema_id: 'org.gnome.shell',
        });

        this._appSystem = Shell.AppSystem.get_default();
        this._appUsage = Shell.AppUsage.get_default();

        this.iconAnimator = new Docking.IconAnimator(this);

        this._signalsHandler.add([
            this._appSystem,
            'installed-changed',
            () => {
                AppFavorites.getAppFavorites().reload();
                this._queueRedisplay();
            },
        ], [
            AppFavorites.getAppFavorites(),
            'changed',
            this._queueRedisplay.bind(this),
        ], [
            this._appSystem,
            'app-state-changed',
            this._queueRedisplay.bind(this),
        ], [
            Docking.DockManager.settings,
            'changed::adaptive-app-order',
            this._queueRedisplay.bind(this),
        ], [
            Docking.DockManager.settings,
            'changed::adaptive-apps-only-when-crowded',
            this._queueRedisplay.bind(this),
        ], [
            Docking.DockManager.settings,
            'changed::preferred-launcher-width',
            this._queueRedisplay.bind(this),
        ], [
            Docking.DockManager.settings,
            'changed::show-show-apps-button',
            this._queueRedisplay.bind(this),
        ], [
            Docking.DockManager.settings,
            'changed::show-apps-always-in-the-edge',
            this._queueRedisplay.bind(this),
        ], [
            Main.overview,
            'item-drag-begin',
            this._onItemDragBegin.bind(this),
        ], [
            Main.overview,
            'item-drag-end',
            this._onItemDragEnd.bind(this),
        ], [
            Main.overview,
            'item-drag-cancelled',
            this._onItemDragCancelled.bind(this),
        ], [
            Main.overview,
            'window-drag-begin',
            this._onWindowDragBegin.bind(this),
        ], [
            Main.overview,
            'window-drag-cancelled',
            this._onWindowDragEnd.bind(this),
        ], [
            Main.overview,
            'window-drag-end',
            this._onWindowDragEnd.bind(this),
        ]);

        const workspaceManager = global.workspace_manager;
        this._signalsHandler.add([
            workspaceManager, 'workspace-added',
            this._syncAdaptiveWorkspaceSignals.bind(this),
        ], [
            workspaceManager, 'workspace-removed',
            this._syncAdaptiveWorkspaceSignals.bind(this),
        ], [
            workspaceManager, 'workspaces-reordered',
            this._queueRedisplay.bind(this),
        ], [
            workspaceManager, 'workspace-switched',
            this._queueRedisplay.bind(this),
        ]);
        this._syncAdaptiveWorkspaceSignals();

        this._signalsHandler.add([
            global.stage, 'captured-event', (_stage, event) => {
                if (event.type() === Clutter.EventType.MOTION) {
                    this._updateActivityHover();
                    this._updatePaddingHover(event);
                } else if (event.type() === Clutter.EventType.LEAVE) {
                    this._updateActivityHover();
                    this._clearPaddingHover();
                }
                return Clutter.EVENT_PROPAGATE;
            },
        ], [Main.overview, 'hiding', () => this._clearPaddingHover()],
        [Main.overview, 'window-drag-begin', () => this._clearPaddingHover()],
        [Docking.DockManager.settings, 'changed::overview-hover-extend-padding',
            () => this._clearPaddingHover()],
        [Docking.DockManager.settings, 'changed::focus-overview-app-on-hover',
            () => this._clearPaddingHover()]);

        this.connect('destroy', this._onDestroy.bind(this));
    }

    _updateActivityHover(clear = false) {
        if (!this._destroying)
            this.activityMode.updatePointer(clear || Main.overview._inWindowDrag);
    }

    _clearPaddingHover() {
        if (!this._paddingHoverIcon)
            return;
        this._paddingHoverIcon._paddingHover = false;
        this._paddingHoverIcon._cancelOverviewHoverFocus();
        this._paddingHoverIcon = null;
    }

    _updatePaddingHover(event) {
        const {settings} = Docking.DockManager;
        if (!settings.overviewHoverExtendPadding || !settings.focusOverviewAppOnHover ||
            !Main.overview.visible || Main.overview._inWindowDrag || !this._dashContainer.mapped) {
            this._clearPaddingHover();
            return;
        }
        let target = null;
        const source = global.stage.get_event_actor(event);
        const dock = Docking.DockManager.getDefault?.()?.getDockByMonitor(this._monitorIndex);
        const paddingActors = [this, dock, dock?._box, this._dashContainer,
            this._scrollView, this._boxContainer, this._box];
        if (paddingActors.includes(source)) {
            const [x, y] = event.get_coords();
            const [dx, dy] = this._dashContainer.get_transformed_position();
            const [dw, dh] = this._dashContainer.get_transformed_size();
            if (x >= dx && x < dx + dw && y >= dy && y < dy + dh) {
                const icons = this.getAppIcons().filter(icon =>
                    icon.mapped && !icon.app.location && !icon.app.isTrash);
                const bounds = icons.map(icon => {
                    const [ix, iy] = icon.get_transformed_position();
                    const [iw, ih] = icon.get_transformed_size();
                    return {
                        icon, start: this._isHorizontal ? ix : iy,
                        end: this._isHorizontal ? ix + iw : iy + ih,
                    };
                }).sort((a, b) => a.start - b.start);
                const position = this._isHorizontal ? x : y;
                if (bounds.length && position < bounds[0].start)
                    target = bounds[0].icon;
                else if (bounds.length && position >= bounds.at(-1).end)
                    target = bounds.at(-1).icon;
                if (target) {
                    const controls = [this._showAppsIcon, ...this.getAppIcons().filter(icon =>
                        icon.app.location || icon.app.isTrash)].filter(actor => actor?.mapped);
                    const edge = target === bounds[0].icon ? bounds[0].start : bounds.at(-1).end;
                    if (controls.some(actor => {
                        const [cx, cy] = actor.get_transformed_position();
                        const [cw, ch] = actor.get_transformed_size();
                        const start = this._isHorizontal ? cx : cy;
                        const end = start + (this._isHorizontal ? cw : ch);
                        return position < edge ? end > position && start < edge
                            : start < position && end > edge;
                    }))
                        target = null;
                }
            }
        }
        if (target === this._paddingHoverIcon)
            return;
        this._clearPaddingHover();
        if (target) {
            this._paddingHoverIcon = target;
            target._paddingHover = true;
            target._onOverviewHoverChanged();
        }
    }

    vfunc_get_preferred_height(forWidth) {
        const [minHeight, natHeight] = super.vfunc_get_preferred_height.call(this, forWidth);
        if (!this._isHorizontal && this._maxHeight !== -1 && natHeight > this._maxHeight)
            return [Math.min(minHeight, this._maxHeight), this._maxHeight];
        else
            return [minHeight, natHeight];
    }

    vfunc_get_preferred_width(forHeight) {
        const [minWidth, natWidth] = super.vfunc_get_preferred_width.call(this, forHeight);
        if (this._isHorizontal && this._maxWidth !== -1 && natWidth > this._maxWidth)
            return [Math.min(minWidth, this._maxWidth), this._maxWidth];
        else
            return [minWidth, natWidth];
    }

    get _container() {
        return this._dashContainer;
    }

    _onDestroy() {
        this.prepareDestroy();
    }

    prepareDestroy() {
        if (this._destroying)
            return;
        this._destroying = true;
        this.activityMode.destroy();
        this._scrollView._d2dDestroying = true;
        this._signalsHandler.destroy();
        if (this._redisplayLater) {
            Utils.laterRemove(this._redisplayLater);
            this._redisplayLater = 0;
        }
        this._clearPaddingHover();
        this.iconAnimator.destroy();

        if (this._requiresVisibilityTimeout) {
            GLib.source_remove(this._requiresVisibilityTimeout);
            delete this._requiresVisibilityTimeout;
        }

        this._clearVisibilityWatch();

        if (this._showLabelTimeoutId) {
            GLib.source_remove(this._showLabelTimeoutId);
            this._showLabelTimeoutId = 0;
        }
    }


    _onItemDragBegin(...args) {
        return Dash.Dash.prototype._onItemDragBegin.call(this, ...args);
    }

    _onItemDragCancelled(...args) {
        return Dash.Dash.prototype._onItemDragCancelled.call(this, ...args);
    }

    _onItemDragEnd(...args) {
        return Dash.Dash.prototype._onItemDragEnd.call(this, ...args);
    }

    _endItemDrag(...args) {
        return Dash.Dash.prototype._endItemDrag.call(this, ...args);
    }

    _onItemDragMotion(...args) {
        return Dash.Dash.prototype._onItemDragMotion.call(this, ...args);
    }

    _appIdListToHash(...args) {
        return Dash.Dash.prototype._appIdListToHash.call(this, ...args);
    }

    _queueRedisplay() {
        if (this._destroying || this._redisplayLater)
            return;
        this._redisplayLater = Utils.laterAdd(Meta.LaterType.BEFORE_REDRAW, () => {
            this._redisplayLater = 0;
            if (this._destroying)
                return GLib.SOURCE_REMOVE;
            try {
                this._redisplay();
            } catch (error) {
                logError(error, 'Dash-to-Dock launcher reconciliation failed');
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _hookUpLabel(...args) {
        return Dash.Dash.prototype._hookUpLabel.call(this, ...args);
    }

    _syncLabel(...args) {
        return Dash.Dash.prototype._syncLabel.call(this, ...args);
    }

    _clearDragPlaceholder(...args) {
        return Dash.Dash.prototype._clearDragPlaceholder.call(this, ...args);
    }

    _clearEmptyDropTarget(...args) {
        return Dash.Dash.prototype._clearEmptyDropTarget.call(this, ...args);
    }

    _isAdaptiveOrderLockedDrag(source) {
        const {settings} = Docking.DockManager;
        if (!settings.adaptiveAppOrder)
            return false;

        // Keep the lock at Dash-to-Dock's drop-policy layer instead of reaching
        // into GNOME Shell's private Draggable implementation. This blocks
        // reordering icons that already belong to this dock while leaving normal
        // click handling and external app-grid drags alone.
        return this._box.get_children().some(actor => {
            const delegate = actor.child?._delegate;
            return delegate === source || delegate === source?._delegate;
        });
    }

    handleDragOver(source, actor, x, y, time) {
        if (this._isAdaptiveOrderLockedDrag(source))
            return DND.DragMotionResult.NO_DROP;

        let ret;
        if (this._isHorizontal) {
            ret = Dash.Dash.prototype.handleDragOver.call(this, source, actor, x, y, time);

            if (ret === DND.DragMotionResult.CONTINUE)
                return ret;
        } else {
            const propertyInjections = new Utils.PropertyInjectionsHandler();
            propertyInjections.add(this._box, 'width', {
                get: () => this._box.get_children().reduce((a, c) => a + c.height, 0),
            });

            if (this._dragPlaceholder) {
                propertyInjections.add(this._dragPlaceholder, 'width', {
                    get: () => this._dragPlaceholder.height,
                });
            }

            ret = Dash.Dash.prototype.handleDragOver.call(this, source, actor, y, x, time);
            propertyInjections.destroy();

            if (ret === DND.DragMotionResult.CONTINUE)
                return ret;

            if (this._dragPlaceholder) {
                this._dragPlaceholder.child.set_width(this.iconSize / 2);
                this._dragPlaceholder.child.set_height(this.iconSize);

                let pos = this._dragPlaceholderPos;
                if (this._isHorizontal &&
                    Clutter.get_default_text_direction() === Clutter.TextDirection.RTL)
                    pos = this._box.get_children() - 1 - pos;

                if (pos !== this._dragPlaceholderPos) {
                    this._dragPlaceholderPos = pos;
                    this._box.set_child_at_index(this._dragPlaceholder,
                        this._dragPlaceholderPos);
                }
            }
        }

        if (this._dragPlaceholder) {
            // Ensure the next and previous icon are visible when moving the
            // placeholder (we're assuming there's room for both of them)
            const children = this._box.get_children();
            if (this._dragPlaceholderPos > 0) {
                ensureActorVisibleInScrollView(this._scrollView,
                    children[this._dragPlaceholderPos - 1]);
            }

            if (this._dragPlaceholderPos >= -1 &&
                this._dragPlaceholderPos < children.length - 1) {
                ensureActorVisibleInScrollView(this._scrollView,
                    children[this._dragPlaceholderPos + 1]);
            }
        }

        return ret;
    }

    acceptDrop(...args) {
        if (this._isAdaptiveOrderLockedDrag(args[0]))
            return false;

        return Dash.Dash.prototype.acceptDrop.call(this, ...args);
    }

    _onWindowDragBegin(...args) {
        return Dash.Dash.prototype._onWindowDragBegin.call(this, ...args);
    }

    _onWindowDragEnd(...args) {
        return Dash.Dash.prototype._onWindowDragEnd.call(this, ...args);
    }

    _onScrollEvent(actor, event) {
        // Keep wheel events available for workspace and window actions
        // until the fitting policy reaches its overflow stage.
        if (!this._fit?.scroll && !this._dragPlaceholder)
            return Clutter.EVENT_PROPAGATE;

        // reset timeout to avid conflicts with the mousehover event
        this._ensureItemVisibility(null);

        // Skip to avoid double events mouse
        if (event.get_scroll_direction() !== Clutter.ScrollDirection.SMOOTH)
            return Clutter.EVENT_STOP;


        let adjustment, delta = 0;

        if (this._isHorizontal) {
            adjustment = this._scrollView.get_hadjustment
                ? this._scrollView.get_hadjustment()
                : this._scrollView.get_hscroll_bar().get_adjustment();
        } else {
            adjustment = this._scrollView.get_vadjustment
                ? this._scrollView.get_vadjustment()
                : this._scrollView.get_vscroll_bar().get_adjustment();
        }

        const increment = adjustment.step_increment;
        const [dx, dy] = event.get_scroll_delta();

        if (this._isHorizontal)
            delta = (Math.abs(dx) > Math.abs(dy) ? dx : dy) * increment;
        else
            delta = dy * increment;

        const value = adjustment.get_value();

        // TODO: Remove this if possible.
        if (Number.isNaN(value))
            adjustment.set_value(delta);
        else
            adjustment.set_value(value + delta);

        return Clutter.EVENT_STOP;
    }

    _clearVisibilityWatch() {
        if (this._ensureActorVisibilityTimeoutId)
            GLib.source_remove(this._ensureActorVisibilityTimeoutId);
        this._ensureActorVisibilityTimeoutId = 0;
        if (this._visibilityWatch) {
            const [actor, id] = this._visibilityWatch;
            this._visibilityWatch = null;
            actor.disconnect(id);
        }
    }

    _ensureItemVisibility(actor) {
        this._clearVisibilityWatch();
        if (this._destroying || !actor?.hover)
            return;
        this._visibilityWatch = [actor, actor.connect('destroy', () => this._ensureItemVisibility(null))];
        this._ensureActorVisibilityTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this._ensureActorVisibilityTimeoutId = 0;
            this._clearVisibilityWatch();
            if (!this._destroying)
                ensureActorVisibleInScrollView(this._scrollView, actor);
            return GLib.SOURCE_REMOVE;
        });
    }

    _getAppRawStableSequence(app) {
        if (!app)
            return Infinity;

        const windows = AppIcons.getInterestingWindows(
            app.get_windows(), this._monitorIndex);

        return windows.reduce((previous, window) =>
            Math.min(previous, window.get_stable_sequence()), Infinity);
    }

    _syncAdaptiveWorkspaceSignals() {
        this._signalsHandler.removeWithLabel(Labels.ADAPTIVE_WORKSPACES);
        const workspaceManager = global.workspace_manager;
        for (let i = 0; i < workspaceManager.n_workspaces; i++) {
            const workspace = workspaceManager.get_workspace_by_index(i);
            this._signalsHandler.addWithLabel(Labels.ADAPTIVE_WORKSPACES,
                [workspace, 'window-added', this._queueRedisplay.bind(this)],
                [workspace, 'window-removed', this._queueRedisplay.bind(this)]);
        }
        this._queueRedisplay();
    }

    _getAppWorkspaceIndex(app) {
        if (!app)
            return Infinity;

        const windows = AppIcons.getInterestingWindows(
            app.get_windows(), this._monitorIndex);
        // Sticky windows belong to every workspace. A normal window gives the
        // app a stable position; a sticky-only app follows the active workspace.
        const positions = windows.filter(window => !window.is_on_all_workspaces())
            .map(window => window.get_workspace()?.index() ?? Infinity);
        if (positions.length)
            return Math.min(...positions);
        return windows.length
            ? global.workspace_manager.get_active_workspace_index()
            : Infinity;
    }

    _compareAppsByWorkspaceAndUsage(appA, appB) {
        const workspaceOrder =
            this._getAppWorkspaceIndex(appA) - this._getAppWorkspaceIndex(appB);
        if (workspaceOrder)
            return workspaceOrder;
        return this._compareAppsByUsage(appA, appB);
    }

    _compareAppsByUsage(appA, appB) {
        if (appA === appB)
            return 0;

        const appIdA = appA?.get_id?.() ?? '';
        const appIdB = appB?.get_id?.() ?? '';

        if (appIdA && appIdB) {
            const usageOrder = this._appUsage.compare(appIdA, appIdB);
            if (usageOrder)
                return usageOrder;
        }

        const sequenceOrder =
            this._getAppRawStableSequence(appA) -
            this._getAppRawStableSequence(appB);
        if (sequenceOrder)
            return sequenceOrder;

        return (appIdA || appA?.get_name?.() || '').localeCompare(
            appIdB || appB?.get_name?.() || '');
    }

    getAppIconAtActor(actor) {
        if (!actor || !this._box.contains(actor))
            return null;

        for (let current = actor; current && current !== this._box; current = current.get_parent()) {
            if (current._delegate instanceof AppIcons.DockAbstractAppIcon)
                return current._delegate;
        }

        return null;
    }

    _createAppItem(app) {
        const appIcon = new AppIcons.makeAppIcon(app, this._monitorIndex, this.iconAnimator);
        appIcon.activityMode = this.activityMode;
        appIcon._indicator?._running.setDockMode?.(this.activityMode);

        if (appIcon._draggable) {
            appIcon._draggable.connect('drag-begin', () => {
                appIcon.opacity = 50;
            });
            appIcon._draggable.connect('drag-end', () => {
                appIcon.opacity = 255;
            });
        }

        appIcon.connectObject('menu-state-changed', (_, opened) => {
            this._itemMenuStateChanged(item, opened);
        }, this);

        const item = new DockDashItemContainer(this._position);
        item.setChild(appIcon);

        appIcon.connectObject('notify::hover', a => this._ensureItemVisibility(a), this);
        appIcon.connectObject('clicked', actor => {
            ensureActorVisibleInScrollView(this._scrollView, actor);
        }, this);

        appIcon.connectObject('key-focus-in', actor => {
            const [xShift, yShift] = ensureActorVisibleInScrollView(this._scrollView, actor);

            // This signal is triggered also by mouse click. The popup menu is opened at the original
            // coordinates. Thus correct for the shift which is going to be applied to the scrollview.
            if (appIcon._menu) {
                appIcon._menu._boxPointer.xOffset = -xShift;
                appIcon._menu._boxPointer.yOffset = -yShift;
            }
        }, this);

        appIcon.connectObject('notify::focused', () => {
            const {settings} = Docking.DockManager;
            if (appIcon.focused && settings.scrollToFocusedApplication)
                ensureActorVisibleInScrollView(this._scrollView, item);
        }, this);

        appIcon.connectObject('notify::urgent', () => {
            if (appIcon.urgent) {
                ensureActorVisibleInScrollView(this._scrollView, item);
                if (Docking.DockManager.settings.showDockUrgentNotify)
                    this._requireVisibility();
            }
        }, this);

        // Override default AppIcon labelActor, now the
        // accessibleName is set at DashItemContainer.setLabelText
        appIcon.labelActor = null;
        item.setLabelText(app.get_name());

        appIcon.icon.setIconSize(this.iconSize);
        this._hookUpLabel(item, appIcon);

        item.connectObject('notify::position', () => appIcon.updateIconGeometry(), appIcon);
        item.connectObject('notify::size', () => appIcon.updateIconGeometry(), appIcon);

        return item;
    }

    _requireVisibility() {
        this.requiresVisibility = true;

        if (this._requiresVisibilityTimeout)
            GLib.source_remove(this._requiresVisibilityTimeout);

        this._requiresVisibilityTimeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            DASH_VISIBILITY_TIMEOUT, () => {
                this._requiresVisibilityTimeout = 0;
                this.requiresVisibility = false;
            });
    }

    /**
     * Return an array with the "proper" appIcons currently in the dash
     */
    getAppIcons() {
        // Only consider children which are "proper"
        // icons (i.e. ignoring drag placeholders) and which are not
        // animating out (which means they will be destroyed at the end of
        // the animation)
        const iconChildren = this._box.get_children().filter(actor => {
            return actor.child &&
                   !!actor.child.icon &&
                   !actor.animatingOut;
        });

        const appIcons = iconChildren.map(actor => {
            return actor.child;
        });

        return appIcons;
    }

    _itemMenuStateChanged(item, opened) {
        Dash.Dash.prototype._itemMenuStateChanged.call(this, item, opened);

        if (opened) {
            this.emit('menu-opened');
        } else {
            // I want to listen from outside when a menu is closed. I used to
            // add a custom signal to the appIcon, since gnome 3.8 the signal
            // calling this callback was added upstream.
            this.emit('menu-closed');
        }
    }

    _isSecondaryDockApp(app) {
        return !!(app?.isTrash || app?.location);
    }

    _newSeparator() {
        const separator = new St.Widget({
            style_class: 'dash-separator',
            x_align: this._isHorizontal ? Clutter.ActorAlign.FILL : Clutter.ActorAlign.CENTER,
            y_align: this._isHorizontal ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL,
            reactive: true,
            track_hover: true,
        });
        separator.connect('notify::hover', actor => this._ensureItemVisibility(actor));
        return separator;
    }

    _measureAxis(actor) {
        actor.ensure_style();
        const sizes = this._isHorizontal
            ? actor.get_preferred_width(-1) : actor.get_preferred_height(-1);
        return sizes[1];
    }

    _axisMargins(actor) {
        return this._isHorizontal
            ? actor.margin_left + actor.margin_right
            : actor.margin_top + actor.margin_bottom;
    }

    _withTheme(actor, length) {
        const node = actor.get_theme_node();
        const [, natural] = this._isHorizontal
            ? node.adjust_preferred_width(length, length)
            : node.adjust_preferred_height(length, length);
        return natural;
    }

    _measureBox(actor, lengths) {
        // St.BoxLayout uses the layout manager's spacing after resolving CSS.
        actor.ensure_style();
        const inner = lengths.reduce((sum, value) => sum + value, 0) +
            Math.max(0, lengths.length - 1) * actor.layout_manager.spacing;
        return this._withTheme(actor, inner) + this._axisMargins(actor);
    }

    _measureTile(item, buttonLength) {

        // DashItemContainer wraps St.Widget's request and normally scales it
        // for animation. Fit the settled tile with both theme adjustments.
        return this._withTheme(item, this._withTheme(item, buttonLength)) +
            this._axisMargins(item);
    }

    _measureLauncherButton(button, size, scaleFactor) {
        const item = button.get_parent();
        const extent = button._launcherExtent;
        if (extent !== undefined)
            this._setLauncherExtent(button, -1);
        try {
            item.ensure_style();
            return this._withFitEdges(item, [button], () => this._measureButton(button, size, scaleFactor));
        } finally {
            if (extent !== undefined)
                this._setLauncherExtent(button, extent);
        }
    }

    _measureButton(button, size, scaleFactor) {
        button.ensure_style();
        const icon = button._delegate.icon;
        icon.ensure_style();
        const texture = icon.icon;
        const delta = (size - icon.iconSize) * scaleFactor;
        let buttonLength;
        if (delta && texture) {
            // Give the existing texture the candidate's natural dimensions
            // without rebuilding it. Its button and icon container resolve
            // theme minimums, padding and borders in both orientations.
            texture.ensure_style?.();
            const [, , w, h] = texture.get_preferred_size();
            const width = texture.natural_width_set
                ? w - texture.margin_left - texture.margin_right : -1;
            const height = texture.natural_height_set
                ? h - texture.margin_top - texture.margin_bottom : -1;
            texture.set_size(Math.max(0, w - texture.margin_left - texture.margin_right + delta),
                Math.max(0, h - texture.margin_top - texture.margin_bottom + delta));
            try {
                buttonLength = this._measureAxis(button);
            } finally {
                texture.set_size(width, height);
            }
        } else {
            buttonLength = this._measureAxis(button);
        }

        return buttonLength;
    }

    _withFitEdges(container, orderedChildren, measure) {
        // St's positional selectors use visible siblings. Evaluate those
        // styles against the candidate without hiding live launcher actors.
        const previous = [];
        for (const [name, edge] of [['first-child', orderedChildren.at(0)],
            ['last-child', orderedChildren.at(-1)]]) {
            for (const child of container.get_children()) {
                if (!(child instanceof St.Widget))
                    continue;
                const active = child.has_style_pseudo_class(name);
                if (active === (child === edge))
                    continue;
                previous.push([child, name, active]);
                if (active)
                    child.remove_style_pseudo_class(name);
                else
                    child.add_style_pseudo_class(name);
            }
        }
        try {
            return measure();
        } finally {
            for (const [child, name, active] of previous) {
                if (active)
                    child.add_style_pseudo_class(name);
                else
                    child.remove_style_pseudo_class(name);
            }
        }
    }

    _planFit(apps, favoriteCount, items) {
        const {settings} = Docking.DockManager;
        const max = this._isHorizontal ? this._maxWidth : this._maxHeight;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const includeShowApps = settings.showShowAppsButton && !Main.overview.isDummy;
        const canHideSecondary = settings.adaptiveAppsOnlyWhenCrowded &&
            (includeShowApps || apps.some(app => this._isSecondaryDockApp(app)));
        this.updateShowAppsButton();

        const hasSeparator = favoriteCount > 0 && favoriteCount < apps.length;
        const separator = hasSeparator && (this._separator ?? this._newSeparator());
        if (separator && !this._separator)
            this._box.add_child(separator);

        const showAppsAtEdge = this._showAppsIcon.get_parent() === this._dashContainer;
        this._fitDetails = [];
        try {
            return planDockFit({
                sizes: this._availableIconSizes,
                available: max < 0 ? Infinity : max,
                canHideSecondary,
                secondaryHidden: this._adaptiveAppsOnlyMode,
                restoreMargin: 4 * scaleFactor,
                preferredWidth: settings.preferredLauncherWidth,
                measure: (size, appsOnly, width) => {
                    const visibleApps = appsOnly
                        ? apps.filter(app => !this._isSecondaryDockApp(app)) : apps;
                    const row = visibleApps.map(app => items.get(app));
                    if (separator && favoriteCount < visibleApps.length)
                        row.splice(favoriteCount, 0, separator);

                    const scrollChildren = [this._box];
                    const dashChildren = [this._scrollView];
                    const showApps = includeShowApps && !appsOnly;
                    if (showApps) {
                        const children = showAppsAtEdge ? dashChildren : scrollChildren;
                        if (settings.showAppsAtTop)
                            children.unshift(this._showAppsIcon);
                        else
                            children.push(this._showAppsIcon);
                    }
                    return this._withFitEdges(this._dashContainer, dashChildren, () =>
                        this._withFitEdges(this._boxContainer, scrollChildren, () =>
                            this._withFitEdges(this._box, row, () => {
                                const lengths = row.map(item => {
                                    if (item === separator)
                                        return this._measureAxis(item);
                                    const base = this._measureLauncherButton(item.child, size, scaleFactor);
                                    const extra = this._isSecondaryDockApp(item.child._delegate.app)
                                        ? 0 : launcherExtraLength(base, width);
                                    return this._measureTile(item, base + extra);
                                });
                                const rowLength = this._measureBox(this._box, lengths);
                                const showAppsLength = showApps ? this._measureTile(this._showAppsIcon,
                                    this._measureLauncherButton(this.showAppsButton, size, scaleFactor)) : 0;
                                const scrollChildrenLengths = scrollChildren.map(item =>
                                    item === this._box ? rowLength : showAppsLength);
                                this._scrollView.ensure_style();
                                const scrollLength = this._withTheme(this._scrollView,
                                    this._measureBox(this._boxContainer, scrollChildrenLengths)) +
                                    this._axisMargins(this._scrollView);
                                const dashLengths = dashChildren.map(item =>
                                    item === this._scrollView ? scrollLength : showAppsLength);
                                const dashLength = this._measureBox(this._dashContainer, dashLengths);
                                const length = this._withTheme(this, dashLength) + this._axisMargins(this);
                                this._fitDetails.push({
                                    size, appsOnly, length, lengths, rowLength, scrollChildrenLengths,
                                    dashLengths, dashLength,
                                    margins: row.map(item => this._axisMargins(item)),
                                    iconSizes: row.map(item => item.child?._delegate?.icon.iconSize),
                                    buttons: row.map(item => item.child?.get_style_pseudo_class()),
                                });
                                return length;
                            })));
                },
            });
        } finally {
            if (separator && !this._separator)
                separator.destroy();
        }
    }

    _setLauncherExtent(button, extent) {
        if (this._isHorizontal)
            button.set_width(extent);
        else
            button.set_height(extent);
    }

    _applyLauncherWidth(width) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        for (const button of this.getAppIcons()) {
            if (this._isSecondaryDockApp(button.app))
                continue;

            if (width === 100 && button._launcherExtent === undefined)
                continue;

            const {icon} = button;
            if (width === 100) {
                this._setLauncherExtent(button, -1);
                delete button._launcherExtent;
            } else {
                const base = this._measureLauncherButton(button, this.iconSize, scaleFactor);
                const stretch = launcherExtraLength(base, width);
                button._launcherExtent = base + stretch - this._axisMargins(button);
                this._setLauncherExtent(button, button._launcherExtent);
            }

            // BaseIcon's content is a vertical box. Its icon bin already
            // centers horizontally; allow it to center on the longer y-axis.
            if (!this._isHorizontal) {
                icon._iconBin.y_expand = width > 100;
                icon._iconBin.y_align = width > 100 ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL;
            }
        }
    }

    _applyIconSize(size) {
        const changed = this.iconSize !== size;
        this.iconSize = size;
        const items = this._box.get_children().filter(actor => actor.child?.icon && !actor.animatingOut);
        for (const item of [...items, this._showAppsIcon]) {
            const icon = item.child._delegate.icon;
            if (icon.iconSize === size)
                continue;

            const scale = icon.iconSize / size;
            icon.setIconSize(size);

            // Animate the texture only. The tile must request its final
            // dimensions immediately, so resizing doesn't cause overflow.
            if (Main.overview.visible && !Main.overview.animationInProgress && this._shownInitially) {
                const texture = icon.icon;
                texture.set_pivot_point(0.5, 0.5);
                texture.set_scale(scale, scale);
                texture.ease({
                    scale_x: 1,
                    scale_y: 1,
                    duration: DASH_ANIMATION_TIME,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        }

        if (this._separator) {
            const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
            if (this._isHorizontal)
                this._separator.height = size * scaleFactor;
            else
                this._separator.width = size * scaleFactor;
        }

        if (changed)
            this.emit('icon-size-changed');
    }

    vfunc_map() {
        super.vfunc_map();
        this._queueRedisplay();
    }

    _redisplay() {
        if (!this.mapped)
            return;

        const favorites = AppFavorites.getAppFavorites().getFavoriteMap();

        let running = this._appSystem.get_running();
        const dockManager = Docking.DockManager.getDefault();
        const {settings} = dockManager;

        this._scrollView.set({
            xAlign: Clutter.ActorAlign.FILL,
            yAlign: Clutter.ActorAlign.FILL,
        });
        if (dockManager.settings.dockExtended) {
            if (!this._isHorizontal) {
                this._scrollView.yAlign = dockManager.settings.alwaysCenterIcons
                    ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START;
            } else {
                this._scrollView.xAlign = dockManager.settings.alwaysCenterIcons
                    ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START;
            }
        }

        running = running.filter(app => visibleApp(app, settings));
        if (settings.hideFloatingWindows || settings.hideTransientWindows ||
            settings.isolateWorkspaces ||
            settings.isolateMonitors) {
            // When using isolation, we filter out apps that have no windows in
            // the current workspace
            const monitorIndex = this._monitorIndex;
            running = running.filter(app =>
                AppIcons.getInterestingWindows(app.get_windows(), monitorIndex).length);
        }

        const children = this._box.get_children().filter(actor =>
            actor.child?._delegate?.app && !actor.animatingOut);
        // Apps currently in the dash
        let oldApps = children.map(actor => actor.child._delegate.app);
        // Apps supposed to be in the dash
        const newApps = [];

        const {showFavorites, showRunning, adaptiveAppOrder} = settings;
        const favoriteApps = Object.values(favorites).filter(app => visibleApp(app, settings) &&
            (!(settings.hideFloatingWindows || settings.hideTransientWindows) ||
                !app.get_windows().length ||
                AppIcons.getInterestingWindows(app.get_windows(), this._monitorIndex).length));
        let staticFavoriteCount = 0;

        if (adaptiveAppOrder) {
            // Running applications follow workspace order first, then GNOME
            // Shell's persistent AppUsage rank within each workspace.
            // Running favorites participate in that same dynamic section; only
            // inactive favorites remain pinned ahead of it.
            const runningSet = new Set(running);

            if (showFavorites) {
                const staticFavorites = showRunning
                    ? favoriteApps.filter(app => !runningSet.has(app))
                    : favoriteApps;
                newApps.push(...staticFavorites);
                staticFavoriteCount = staticFavorites.length;
            }

            if (showRunning) {
                running.sort(this._compareAppsByWorkspaceAndUsage.bind(this));
                for (const app of running) {
                    if (!newApps.includes(app))
                        newApps.push(app);
                }
            }
        } else {
            if (showFavorites) {
                newApps.push(...favoriteApps);
                staticFavoriteCount = favoriteApps.length;
            }

            if (showRunning) {
                // Upstream behavior: retain the existing running-app positions so
                // redisplay() itself does not continuously reshuffle the dock.

                // First: add the apps from the oldApps list that are still running
                oldApps.forEach(oldApp => {
                    const index = running.indexOf(oldApp);
                    if (index > -1) {
                        const [app] = running.splice(index, 1);
                        if (!showFavorites || !(app.get_id() in favorites))
                            newApps.push(app);
                    }
                });

                // Second: add the new apps
                running.forEach(app => {
                    if (!showFavorites || !(app.get_id() in favorites))
                        newApps.push(app);
                });
            }
        }

        this._signalsHandler.removeWithLabel(Labels.SHOW_MOUNTS);
        if (dockManager.removables) {
            this._signalsHandler.addWithLabel(Labels.SHOW_MOUNTS,
                dockManager.removables, 'changed', this._queueRedisplay.bind(this));
            dockManager.removables.getApps().forEach(removable => {
                if (!newApps.includes(removable))
                    newApps.push(removable);
            });
        } else {
            oldApps = oldApps.filter(app => !app.location || app.isTrash);
        }

        if (dockManager.trash) {
            const trashApp = dockManager.trash.getApp();
            if (!newApps.includes(trashApp))
                newApps.push(trashApp);
        } else {
            oldApps = oldApps.filter(app => !app.isTrash);
        }

        // Missing tiles get their real theme ancestry during measurement.
        // Reuse tiles selected for the dock; candidates suppressed by the
        // policy are disposed before rendering.
        const tiles = new Map(children.filter(item => !item.animatingOut)
            .map(item => [item.child._delegate.app, item]));
        const staged = new Map();
        const previousFit = this._fit;
        try {
            for (const app of newApps) {
                if (!tiles.has(app)) {
                    const item = this._createAppItem(app);
                    staged.set(app, item);
                    tiles.set(app, item);
                    this._box.add_child(item);
                }
            }
            this._fit = this._planFit(newApps, staticFavoriteCount, tiles);
        } catch (error) {
            for (const item of staged.values())
                item.destroy();
            staged.clear();
            throw error;
        } finally {
            for (const item of staged.values())
                this._box.remove_child(item);
        }

        this._adaptiveAppsOnlyMode = this._fit.appsOnly;
        this._showAppsIcon.visible = !Main.overview.isDummy && settings.showShowAppsButton &&
            !this._adaptiveAppsOnlyMode;
        if (this._adaptiveAppsOnlyMode) {
            for (let i = newApps.length - 1; i >= 0; i--) {
                if (this._isSecondaryDockApp(newApps[i]))
                    newApps.splice(i, 1);
            }
        }

        const createItem = app => {
            const item = staged.get(app);
            if (item) {
                staged.delete(app);
                return item;
            }
            return this._createAppItem(app);
        };

        // Temporary remove the separator so that we don't compute to position icons
        const oldSeparatorPos = this._box.get_children().indexOf(this._separator);
        if (this._separator)
            this._box.remove_child(this._separator);

        // Figure out the actual changes to the list of items; we iterate
        // over both the list of items currently in the dash and the list
        // of items expected there, and collect additions and removals.
        // Moves are both an addition and a removal, where the order of
        // the operations depends on whether we encounter the position
        // where the item has been added first or the one from where it
        // was removed.
        // There is an assumption that only one item is moved at a given
        // time; when moving several items at once, everything will still
        // end up at the right position, but there might be additional
        // additions/removals (e.g. it might remove all the launchers
        // and add them back in the new order even if a smaller set of
        // additions and removals is possible).
        // If above assumptions turns out to be a problem, we might need
        // to use a more sophisticated algorithm, e.g. Longest Common
        // Subsequence as used by diff.

        const addedItems = [];
        const removedActors = [];

        let newIndex = 0;
        let oldIndex = 0;
        while (newIndex < newApps.length || oldIndex < oldApps.length) {
            const oldApp = oldApps.length > oldIndex ? oldApps[oldIndex] : null;
            const newApp = newApps.length > newIndex ? newApps[newIndex] : null;

            // No change at oldIndex/newIndex
            if (oldApp === newApp) {
                oldIndex++;
                newIndex++;
                continue;
            }

            // App removed at oldIndex
            if (oldApp && !newApps.includes(oldApp)) {
                removedActors.push(children[oldIndex]);
                oldIndex++;
                continue;
            }

            // App added at newIndex
            if (newApp && !oldApps.includes(newApp)) {
                addedItems.push({
                    app: newApp,
                    item: createItem(newApp),
                    pos: newIndex,
                });
                newIndex++;
                continue;
            }

            // App moved
            const nextApp = newApps.length > newIndex + 1
                ? newApps[newIndex + 1] : null;
            const insertHere = nextApp && nextApp === oldApp;
            const alreadyRemoved = removedActors.reduce((result, actor) => {
                const removedApp = actor.child._delegate.app;
                return result || removedApp === newApp;
            }, false);

            if (insertHere || alreadyRemoved) {
                const newItem = createItem(newApp);
                addedItems.push({
                    app: newApp,
                    item: newItem,
                    pos: newIndex + removedActors.length,
                });
                newIndex++;
            } else {
                removedActors.push(children[oldIndex]);
                oldIndex++;
            }
        }

        for (const item of staged.values())
            item.destroy();

        for (let i = 0; i < addedItems.length; i++) {
            this._box.insert_child_at_index(addedItems[i].item,
                addedItems[i].pos);
        }

        const removedStillShown = new Set();
        const changesConsumeSpace = addedItems.length > 0 ||
            previousFit?.size !== this._fit.size || previousFit?.appsOnly !== this._fit.appsOnly ||
            previousFit?.width !== this._fit.width;
        for (let i = 0; i < removedActors.length; i++) {
            const item = removedActors[i];

            // Don't animate item removal when the overview is transitioning
            // or hidden
            if (!this._fit.scroll && changesConsumeSpace) {
                item.destroy();
            } else if (!Main.overview.animationInProgress) {
                item.connect('destroy', () => this._queueRedisplay());
                item.animateOutAndDestroy();
                removedStillShown.add(item);
            } else {
                item.destroy();
            }
        }

        // Update separator. In adaptive mode, running favorites live in the
        // dynamic section, so only truly static favorite launchers count here.
        const nFavorites = staticFavoriteCount;
        const nIcons = newApps.length;
        if (nFavorites > 0 && nFavorites < nIcons) {
            this._separator ??= this._newSeparator();
            let pos = nFavorites + this._animatingPlaceholdersCount;
            if (this._dragPlaceholder)
                pos++;
            const removedFavorites = removedActors.filter(a =>
                children.indexOf(a) < oldSeparatorPos);
            pos += removedFavorites.filter(actor => removedStillShown.has(actor)).length;
            if (this._separator.get_parent())
                this._box.set_child_at_index(this._separator, pos);
            else
                this._box.insert_child_at_index(this._separator, pos);
        } else if (this._separator) {
            this._separator.destroy();
            this._separator = null;
        }

        this._applyIconSize(this._fit.size);
        this._applyLauncherWidth(this._fit.width);

        // Skip animations on first run when adding the initial set
        // of items, to avoid all items zooming in at once
        const animate = this._shownInitially &&
            !Main.layoutManager._startingUp;

        if (!this._shownInitially)
            this._shownInitially = true;

        addedItems.forEach(({item}) => item.show(animate));

        // This will update the size, and the corresponding number for each icon
        this._updateNumberOverlay();

        this.updateShowAppsButton();
    }

    _updateNumberOverlay() {
        const appIcons = this.getAppIcons();
        let counter = 1;
        appIcons.forEach(icon => {
            if (counter < 10) {
                icon.setNumberOverlay(counter);
                counter++;
            } else if (counter === 10) {
                icon.setNumberOverlay(0);
                counter++;
            } else {
                // No overlay after 10
                icon.setNumberOverlay(-1);
            }
            icon.updateNumberOverlay();
        });
    }

    toggleNumberOverlay(activate) {
        const appIcons = this.getAppIcons();
        appIcons.forEach(icon => {
            icon.toggleNumberOverlay(activate);
        });
    }

    _initializeIconSize(maxSize) {
        const maxAllowed = baseIconSizes[baseIconSizes.length - 1];
        maxSize = Math.min(maxSize, maxAllowed);

        if (Docking.DockManager.settings.iconSizeFixed) {
            this._availableIconSizes = [maxSize];
        } else {
            this._availableIconSizes = baseIconSizes.filter(val => {
                return val < maxSize;
            });
            this._availableIconSizes.push(maxSize);
        }
    }

    setIconSize(maxSize, doNotAnimate) {
        this._initializeIconSize(maxSize);

        if (doNotAnimate)
            this._shownInitially = false;

        this._queueRedisplay();
    }

    /**
     * Reset the displayed apps icon to maintain the correct order when changing
     * show favorites/show running settings
     */
    resetAppIcons() {
        const children = this._box.get_children().filter(actor => {
            return actor.child &&
                   !!actor.child.icon;
        });
        for (let i = 0; i < children.length; i++) {
            const item = children[i];
            item.destroy();
        }

        // to avoid ugly animations, just suppress them like when dash is first loaded.
        this._shownInitially = false;
        this._redisplay();
    }

    get showAppsButton() {
        return this._showAppsIcon.toggleButton;
    }

    showShowAppsButton() {
        if (this._adaptiveAppsOnlyMode) {
            this._showAppsIcon.visible = false;
            return;
        }

        this._showAppsIcon.visible = true;
        this._showAppsIcon.show(true);
        this.updateShowAppsButton();
    }

    hideShowAppsButton() {
        this._showAppsIcon.visible = false;
    }

    get maxWidth() {
        return this._maxWidth;
    }

    get maxHeight() {
        return this._maxHeight;
    }

    set maxWidth(maxWidth) {
        this.setMaxSize(maxWidth, this._maxHeight);
    }

    set maxHeight(maxHeight) {
        this.setMaxSize(this._maxWidth, maxHeight);
    }

    setMaxSize(maxWidth, maxHeight) {
        if (this._maxWidth === maxWidth &&
            this._maxHeight === maxHeight)
            return;

        this._maxWidth = maxWidth;
        this._maxHeight = maxHeight;
        this._queueRedisplay();
    }

    updateShowAppsButton() {
        const {settings} = Docking.DockManager;
        const notifiedProperties = [];
        const showAppsContainer = settings.showAppsAlwaysInTheEdge || !settings.dockExtended
            ? this._dashContainer : this._boxContainer;
        const needsFirstLastChildWorkaround = Config.PACKAGE_VERSION.split('.')[0] < 49;

        if (needsFirstLastChildWorkaround) {
            this._signalsHandler.addWithLabel(Labels.FIRST_LAST_CHILD_WORKAROUND,
                showAppsContainer, 'notify',
                (_obj, pspec) => notifiedProperties.push(pspec.name));
        }

        if (this._showAppsIcon.get_parent() !== showAppsContainer) {
            this._showAppsIcon.get_parent()?.remove_child(this._showAppsIcon);

            if (Docking.DockManager.settings.showAppsAtTop)
                showAppsContainer.insert_child_below(this._showAppsIcon, null);
            else
                showAppsContainer.insert_child_above(this._showAppsIcon, null);
        } else if (settings.showAppsAtTop) {
            showAppsContainer.set_child_below_sibling(this._showAppsIcon, null);
        } else {
            showAppsContainer.set_child_above_sibling(this._showAppsIcon, null);
        }

        if (needsFirstLastChildWorkaround) {
            this._signalsHandler.removeWithLabel(Labels.FIRST_LAST_CHILD_WORKAROUND);

            // This is indeed ugly, but we need to ensure that the last and first
            // visible widgets are re-computed by St, that is buggy because of a
            // mutter issue that is being fixed:
            // https://gitlab.gnome.org/GNOME/mutter/-/merge_requests/2047
            if (!notifiedProperties.includes('first-child'))
                showAppsContainer.notify('first-child');
            if (!notifiedProperties.includes('last-child'))
                showAppsContainer.notify('last-child');
        }
    }
});


/**
 * This is a copy of the same function in utils.js, but also adjust horizontal scrolling
 * and perform few further checks on the current value to avoid changing the values when
 * it would be clamp to the current one in any case.
 * Return the amount of shift applied
 *
 * @param scrollView
 * @param actor
 */
function ensureActorVisibleInScrollView(scrollView, actor) {
    if (scrollView._d2dDestroying)
        return [0, 0];
    // access to scrollView.[hv]scroll was deprecated in gnome 46
    // instead, adjustment can be accessed directly
    // keep old way for backwards compatibility (gnome <= 45)
    const vAdjustment = scrollView.vadjustment ?? scrollView.vscroll.adjustment;
    const hAdjustment = scrollView.hadjustment ?? scrollView.hscroll.adjustment;
    const {value: vValue0, pageSize: vPageSize, upper: vUpper} = vAdjustment;
    const {value: hValue0, pageSize: hPageSize, upper: hUpper} = hAdjustment;
    let [hValue, vValue] = [hValue0, vValue0];
    let vOffset = 0;
    let hOffset = 0;

    const fade = scrollView.get_effect('fade');
    if (fade) {
        vOffset = fade.fade_margins.top;
        hOffset = fade.fade_margins.left;
    }

    const box = actor.get_allocation_box();
    let {y1} = box, {y2} = box, {x1} = box, {x2} = box;

    let parent = actor.get_parent();
    while (parent !== scrollView) {
        if (!parent)
            throw new Error('Actor not in scroll view');

        const parentBox = parent.get_allocation_box();
        y1 += parentBox.y1;
        y2 += parentBox.y1;
        x1 += parentBox.x1;
        x2 += parentBox.x1;
        parent = parent.get_parent();
    }

    if (y1 < vValue + vOffset)
        vValue = Math.max(0, y1 - vOffset);
    else if (vValue < vUpper - vPageSize && y2 > vValue + vPageSize - vOffset)
        vValue = Math.min(vUpper - vPageSize, y2 + vOffset - vPageSize);

    if (x1 < hValue + hOffset)
        hValue = Math.max(0, x1 - hOffset);
    else if (hValue < hUpper - hPageSize && x2 > hValue + hPageSize - hOffset)
        hValue = Math.min(hUpper - hPageSize, x2 + hOffset - hPageSize);

    if (vValue !== vValue0) {
        vAdjustment.ease(vValue, {
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            duration: Util.SCROLL_TIME,
        });
    }

    if (hValue !== hValue0) {
        hAdjustment.ease(hValue, {
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            duration: Util.SCROLL_TIME,
        });
    }

    return [hValue - hValue0, vValue - vValue0];
}
