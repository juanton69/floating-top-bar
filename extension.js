// SPDX-License-Identifier: GPL-3.0-or-later
// Floating, rounded, narrower GNOME top bar. Settings live in prefs.js.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const FIXED_THEME_NAME = 'FloatingTopBar';
const LIGHT_TEXT_CLASS = 'floating-top-bar-light-text';
const DARK_TEXT_CLASS = 'floating-top-bar-dark-text';
// White text on this gray still clears a rough 4.5:1 contrast. Above it, use dark text.
// Opacity scales it, so a faint bar keeps light text.
const DARK_TEXT_FROM = 46;
const BLUR_UUID = 'blur-my-shell@aunetx';
const USER_THEME_UUID = 'user-theme@gnome-shell-extensions.gcampax.github.com';
const BLUR_WIDGET = 'bms-panel-blurred-widget';
const TOP_BAR_PIPELINE = 'pipeline_top_bar';

function clampInt(value, lower, upper) {
    return Math.min(upper, Math.max(lower, Math.round(value)));
}

function parseHexColor(hex) {
    const match = /^#([0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
    if (!match)
        return [255, 255, 255];
    const value = Number.parseInt(match[1], 16);
    return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

// A centered box-shadow reads as a halo behind the bar. Intensity 0 omits it.
function glowShadow(intensity, hex) {
    if (intensity <= 0)
        return null;
    const [red, green, blue] = parseHexColor(hex);
    const blur = Math.round(8 + intensity * 0.4);
    const spread = Math.round(intensity * 0.14);
    const alpha = (0.2 + 0.65 * (intensity / 100)).toFixed(2);
    return `0 0 ${blur}px ${spread}px rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function settingsFromExtension(uuid, schemaId) {
    const extension = Main.extensionManager.lookup(uuid);
    const dir = extension?.dir?.get_child('schemas');
    if (!dir?.query_exists(null))
        return null;

    let source;
    try {
        source = Gio.SettingsSchemaSource.new_from_directory(
            dir.get_path(),
            Gio.SettingsSchemaSource.get_default(),
            false);
    } catch (error) {
        console.warn(`floating-top-bar: schema source failed: ${error.message}`);
        return null;
    }

    const schema = source.lookup(schemaId, true);
    if (!schema)
        return null;
    return new Gio.Settings({settings_schema: schema});
}

// GJS deepUnpack() opens one variant level. Blur my Shell stores each
// pipeline field in its own variant, so walk until the values are plain.
function unpackValue(value, depth = 0) {
    if (value == null || depth > 32)
        return value;
    if (typeof value.deepUnpack === 'function') {
        const unpacked = value.deepUnpack();
        if (unpacked === value)
            return value;
        return unpackValue(unpacked, depth + 1);
    }
    if (Array.isArray(value))
        return value.map(child => unpackValue(child, depth + 1));
    if (typeof value === 'object' && value.constructor === Object) {
        const result = {};
        for (const [key, child] of Object.entries(value))
            result[key] = unpackValue(child, depth + 1);
        return result;
    }
    return value;
}

function packParam(value) {
    if (typeof value === 'boolean')
        return GLib.Variant.new_boolean(value);
    if (typeof value === 'number' && Number.isInteger(value))
        return GLib.Variant.new_int32(value);
    if (typeof value === 'number')
        return GLib.Variant.new_double(value);
    if (typeof value === 'string')
        return GLib.Variant.new_string(value);
    if (Array.isArray(value) && value.length === 4 &&
        value.every(component => typeof component === 'number'))
        return new GLib.Variant('(dddd)', value);
    throw new Error(`unsupported pipeline parameter ${JSON.stringify(value)}`);
}

function packEffect(effect) {
    const params = {};
    for (const [key, value] of Object.entries(effect.params ?? {}))
        params[key] = packParam(value);
    return new GLib.Variant('a{sv}', {
        type: GLib.Variant.new_string(effect.type),
        id: GLib.Variant.new_string(effect.id),
        params: new GLib.Variant('a{sv}', params),
    });
}

function packPipelines(pipelines) {
    const packed = {};
    for (const [id, pipeline] of Object.entries(pipelines)) {
        packed[id] = {
            name: GLib.Variant.new_string(pipeline.name),
            effects: new GLib.Variant('av', pipeline.effects.map(packEffect)),
        };
    }
    return new GLib.Variant('a{sa{sv}}', packed);
}

function collectNamed(actor, name, found) {
    if (!actor)
        return;
    if (actor.name === name || actor.get_name?.() === name)
        found.push(actor);
    const count = actor.get_n_children?.() ?? 0;
    for (let i = 0; i < count; i++)
        collectNamed(actor.get_child_at_index(i), name, found);
}

export default class FloatingTopBarExtension extends Extension {
    enable() {
        this._applyIdle = 0;
        this._applyForce = false;
        this._settleGeneration = 0;
        this._panelBoxId = 0;
        this._blurOriginalStyles = new Map();
        this._settings = this.getSettings();
        this._originalPanelStyle = Main.panel.style;
        this._lookupCompanions();

        this._settings.connectObject('changed', () => this._queueApply(false), this);
        this._extensionStateId = Main.extensionManager.connect(
            'extension-state-changed', () => {
                this._lookupCompanions();
                // Other extensions finish the panel after we do. Apply again,
                // and force a real restyle if the margins never landed.
                this._queueApply(!this._marginsMatch());
            });
        this._panelBoxId = Main.layoutManager.panelBox.connect(
            'child-added', () => this._queueApply(true));
        Main.panel.connectObject('style-changed', () => this._queueApply(false), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._queueApply(true), this);
        St.ThemeContext.get_for_stage(global.stage).connectObject(
            'changed', () => this._queueApply(true), this);

        this._retireFixedTheme();
        this._apply(true);
        this._scheduleSettle();

        if (Main.layoutManager._startingUp) {
            this._startupId = Main.layoutManager.connect('startup-complete', () => {
                this._disconnectStartup();
                this._retireFixedTheme();
                this._scheduleSettle();
            });
        }
    }

    _lookupCompanions() {
        this._blurSettings ??= settingsFromExtension(
            BLUR_UUID, 'org.gnome.shell.extensions.blur-my-shell');
        this._blurPanel ??= settingsFromExtension(
            BLUR_UUID, 'org.gnome.shell.extensions.blur-my-shell.panel');
        this._userTheme ??= settingsFromExtension(
            USER_THEME_UUID, 'org.gnome.shell.extensions.user-theme');
    }

    disable() {
        this._settleGeneration += 1;
        this._disconnectStartup();
        if (this._applyIdle) {
            GLib.source_remove(this._applyIdle);
            this._applyIdle = 0;
        }
        if (this._panelBoxId) {
            Main.layoutManager.panelBox.disconnect(this._panelBoxId);
            this._panelBoxId = 0;
        }
        if (this._extensionStateId) {
            Main.extensionManager.disconnect(this._extensionStateId);
            this._extensionStateId = 0;
        }
        this._settings?.disconnectObject(this);
        Main.panel.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        this._settings = null;

        Main.panel.style = this._originalPanelStyle;
        this._originalPanelStyle = null;
        this._clearTextClasses();

        for (const [actor, style] of this._blurOriginalStyles ?? []) {
            try {
                actor.style = style;
            } catch (error) {
                // The blur actor can already be destroyed during shell startup.
            }
        }
        this._blurOriginalStyles = null;
        this._blurSettings = null;
        this._blurPanel = null;
        this._userTheme = null;
    }

    _disconnectStartup() {
        if (!this._startupId)
            return;
        Main.layoutManager.disconnect(this._startupId);
        this._startupId = 0;
    }

    // Shell ignores a style assignment when the string is unchanged, and at
    // login the first assignment happens before the panel and its blur exist.
    // Keep forcing a real change until the margins are the ones in the settings.
    _scheduleSettle() {
        this._settleGeneration += 1;
        const generation = this._settleGeneration;
        for (const delay of [0, 150, 500, 1200, 2500]) {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                if (generation !== this._settleGeneration || !this._settings)
                    return GLib.SOURCE_REMOVE;
                this._apply(true);
                if (this._marginsMatch())
                    this._settleGeneration += 1;
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _queueApply(force) {
        if (force)
            this._applyForce = true;
        if (this._applyIdle)
            return;
        this._applyIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._applyIdle = 0;
            const applyForce = this._applyForce;
            this._applyForce = false;
            if (this._settings)
                this._apply(applyForce);
            return GLib.SOURCE_REMOVE;
        });
    }

    _spec() {
        const top = this._settings.get_int('top-margin');
        const side = this._settings.get_int('side-margin');
        const bottom = this._settings.get_int('bottom-margin');
        const radius = this._settings.get_int('corner-radius');
        const layers = [];
        if (this._settings.get_boolean('shadow'))
            layers.push('0 4px 16px rgba(0, 0, 0, 0.38)');
        const glow = glowShadow(
            clampInt(this._settings.get_int('glow-intensity'), 0, 100),
            this._settings.get_string('glow-color'));
        if (glow)
            layers.push(glow);
        const shadow = layers.length
            ? `box-shadow: ${layers.join(', ')};`
            : 'box-shadow: none;';
        const lightness = clampInt(this._settings.get_int('background-lightness'), 0, 100);
        const opacity = clampInt(this._settings.get_int('background-opacity'), 0, 100);
        const channel = Math.round(lightness * 255 / 100);
        const alpha = (opacity / 100).toFixed(2);
        // Blur my Shell paints the panel with !important. An inline color
        // without !important never wins, so the sliders would do nothing.
        const background =
            `background-color: rgba(${channel}, ${channel}, ${channel}, ${alpha}) !important;`;
        const css =
            `margin-top: ${top}px; margin-right: ${side}px; ` +
            `margin-bottom: ${bottom}px; margin-left: ${side}px; ` +
            `border-radius: ${radius}px; ${shadow} ${background}`;
        return {top, side, bottom, radius, lightness, opacity, css};
    }

    _marginsMatch() {
        if (!this._settings || typeof Main.panel.get_margin_top !== 'function')
            return true;
        const {top, side, bottom} = this._spec();
        const close = (actual, expected) => Math.abs(actual - expected) < 0.5;
        try {
            return close(Main.panel.get_margin_top(), top) &&
                close(Main.panel.get_margin_right(), side) &&
                close(Main.panel.get_margin_bottom(), bottom) &&
                close(Main.panel.get_margin_left(), side);
        } catch (error) {
            return true;
        }
    }

    _apply(force = false) {
        const {radius, lightness, opacity, css} = this._spec();
        const styleMatches = Main.panel.style === css;
        if (force || !styleMatches || !this._marginsMatch()) {
            // Assigning the same string is ignored, so clear it before
            // writing the real style. That is what a manual toggle does.
            if (Main.panel.style)
                Main.panel.style = '';
            Main.panel.style = css;
            Main.panel.queue_relayout();
        }

        this._applyTextContrast(lightness, opacity);
        this._styleBlurWidgets(radius);
        this._syncBlurRadius(radius);
    }

    _applyTextContrast(lightness, opacity) {
        const darkText = lightness * (opacity / 100) >= DARK_TEXT_FROM;
        const add = darkText ? DARK_TEXT_CLASS : LIGHT_TEXT_CLASS;
        const remove = darkText ? LIGHT_TEXT_CLASS : DARK_TEXT_CLASS;
        if (Main.panel.has_style_class_name(remove))
            Main.panel.remove_style_class_name(remove);
        if (!Main.panel.has_style_class_name(add))
            Main.panel.add_style_class_name(add);
    }

    _clearTextClasses() {
        for (const name of [LIGHT_TEXT_CLASS, DARK_TEXT_CLASS]) {
            if (Main.panel.has_style_class_name(name))
                Main.panel.remove_style_class_name(name);
        }
    }

    _styleBlurWidgets(radius) {
        const found = [];
        collectNamed(Main.layoutManager.panelBox, BLUR_WIDGET, found);
        const style = `border-radius: ${radius}px;`;
        for (const actor of found) {
            if (!this._blurOriginalStyles.has(actor)) {
                this._blurOriginalStyles.set(actor, actor.style);
                actor.connect('destroy', () => this._blurOriginalStyles?.delete(actor));
            }
            try {
                if (actor.style !== style)
                    actor.style = style;
            } catch (error) {
                this._blurOriginalStyles.delete(actor);
            }
        }
    }

    _syncBlurRadius(radius) {
        try {
            if (this._blurPanel?.get_int('corner-radius') !== radius)
                this._blurPanel?.set_int('corner-radius', radius);
            if (!this._blurSettings)
                return;

            const pipelines = unpackValue(this._blurSettings.get_value('pipelines'));
            const pipeline = pipelines?.[TOP_BAR_PIPELINE];
            if (!Array.isArray(pipeline?.effects))
                return;

            let changed = false;
            const effects = pipeline.effects.map(effect => {
                const params = {...(effect.params ?? {})};
                if (effect.type === 'corner' && params.radius !== radius) {
                    params.radius = radius;
                    changed = true;
                }
                return {type: effect.type, id: effect.id, params};
            });
            if (!changed)
                return;

            pipelines[TOP_BAR_PIPELINE] = {name: pipeline.name, effects};
            this._blurSettings.set_value('pipelines', packPipelines(pipelines));
        } catch (error) {
            console.warn(`floating-top-bar: could not update blur radius: ${error.message}`);
        }
    }

    _retireFixedTheme() {
        if (!this._userTheme)
            return;
        if (this._userTheme.get_string('name') !== FIXED_THEME_NAME)
            return;
        this._userTheme.set_string('name', '');
    }
}
