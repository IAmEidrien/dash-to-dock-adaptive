// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: MIT
import Gtk from 'gi://Gtk?version=4.0';
import Gio from 'gi://Gio';
const app = new Gtk.Application({
    application_id: ARGV[0],
    flags: ARGV.length > 1 ? Gio.ApplicationFlags.NON_UNIQUE : Gio.ApplicationFlags.DEFAULT_FLAGS,
});
app.connect('activate', () =>
    new Gtk.ApplicationWindow({
        application: app,
        title: ARGV[1] ?? ARGV[0],
        default_width: 400,
        default_height: 300,
    }).present()
);
app.run([]);
