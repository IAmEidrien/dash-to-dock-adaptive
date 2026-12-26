# SPDX-FileCopyrightText: Eidrien
# SPDX-License-Identifier: MIT
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import time

p = argparse.ArgumentParser()
p.add_argument('--cpu', action='store_true')
p.add_argument('--fit', action='store_true')
p.add_argument('--launcher-visibility', action='store_true')
p.add_argument('--click-actions', action='store_true')
p.add_argument('--extra-extension', type=Path, action='append', default=[])
p.add_argument('--multi-monitor', action='store_true')
p.add_argument('--position', type=int, choices=range(4), default=2)
p.add_argument('--scale', type=int, choices=[1, 2], default=1)
p.add_argument('--theme', type=Path)
p.add_argument('--baseline', action='store_true')
p.add_argument('--baseline-source', type=Path)
p.add_argument('--baseline-ref', default='30c263c')
p.add_argument('--output', required=True, type=Path)
p.add_argument('--dnd', choices=['on', 'off'], default='on')
p.add_argument('--counter', choices=['true', 'false'], default='true')
a = p.parse_args()
major = subprocess.check_output(['gnome-shell', '--version'], text=True).strip().split()[-1].split('.')[0]
root = a.output.resolve()
root.mkdir(parents=True, exist_ok=False)
if a.theme:
    shutil.copy(a.theme, root / 'review-theme.css')
for name in ['config', 'data', 'cache', 'runtime']:
    (root / name).mkdir(mode=0o700)
extensions = root / 'data/gnome-shell/extensions'
extensions.mkdir(parents=True)
target = extensions / 'dash-to-dock-adaptive@eidrien.local'
shutil.copytree(Path(__file__).resolve().parents[2], target,
                ignore=shutil.ignore_patterns('.git', '_build', '__pycache__'))
if a.baseline:
    for filename in ['dash.js', 'docking.js', 'theming.js']:
        (target / filename).write_bytes((a.baseline_source / filename).read_bytes() if a.baseline_source else
            subprocess.check_output(['git', 'show', f'{a.baseline_ref}:{filename}'], cwd=Path(__file__).resolve().parents[2]))
subprocess.run(['glib-compile-schemas', '--strict', str(target / 'schemas')], check=True)
extra_ids = []
for source in a.extra_extension:
    uuid = json.loads((source / 'metadata.json').read_text())['uuid']
    companion = extensions / uuid
    shutil.copytree(source, companion, ignore=shutil.ignore_patterns('.git', 'tests', '*.zip'))
    if (companion / 'schemas').is_dir():
        subprocess.run(['glib-compile-schemas', '--strict', str(companion / 'schemas')], check=True)
    extra_ids.append(uuid)
probe = extensions / 'd2d-review@eidrien.local'
probe.mkdir()
(probe / 'metadata.json').write_text(json.dumps(dict(uuid=probe.name, name='D2D review probe', description='Isolated PR review', **{'shell-version': [major]})))
probe_file = 'click-actions.js' if a.click_actions else 'launcher-visibility.js' if a.launcher_visibility else 'dock-fit.js' if a.fit else 'cpu-activity.js' if a.cpu else 'dock-lifecycle.js'
shutil.copy(Path(__file__).with_name(probe_file), probe / 'extension.js')
shutil.copy(Path(__file__).with_name('cpu-client.js' if a.cpu else 'dock-client.js'), root / 'client.js')
apps = root / 'data/applications'
apps.mkdir()
for name in ['First', 'Second', 'Third', 'Fourth', 'Fifth'] if a.fit else ['First', 'Second']:
    appid = f'org.eidrien.D2DReview{name}'
    (apps / f'{appid}.desktop').write_text(f'[Desktop Entry]\nType=Application\nName={name} review client\nExec=gjs -m {root}/client.js {appid}\nIcon=utilities-terminal\nStartupWMClass={appid}\n')
if a.launcher_visibility:
    (apps / 'org.eidrien.D2DReviewIdle.desktop').write_text(
        '[Desktop Entry]\nType=Application\nName=Idle review client\nExec=true\nIcon=utilities-terminal\n')
env = dict(os.environ, D2D_BASELINE='1' if a.baseline else '', REVIEW_ROOT=str(root), REVIEW_POSITION=str(a.position), REVIEW_SCALE=str(a.scale), LIBGL_ALWAYS_SOFTWARE='1', GALLIUM_DRIVER='llvmpipe',
           REVIEW_EXTENSIONS=json.dumps(extra_ids), GTK_A11Y='none',
           XDG_CONFIG_HOME=str(root/'config'), XDG_DATA_HOME=str(root/'data'), XDG_CACHE_HOME=str(root/'cache'),
           XDG_RUNTIME_DIR=str(root/'runtime'), XDG_SESSION_TYPE='wayland', XDG_CURRENT_DESKTOP='GNOME',
           GSETTINGS_BACKEND='dconf', DBUS_SYSTEM_BUS_ADDRESS=f'unix:path={root}/runtime/system-bus')
for name, directories in [('GI_TYPELIB_PATH', ['/usr/lib/gnome-shell/girepository-1.0', '/usr/lib/gnome-shell']),
                          ('LD_LIBRARY_PATH', ['/usr/lib/gnome-shell'])]:
    env[name] = ':'.join([d for d in directories if Path(d).is_dir()] + ([env[name]] if env.get(name) else []))
flags = '--nested --wayland --no-x11 --sm-disable'
if int(major) >= 50 or a.multi_monitor:
    flags = '--headless --virtual-monitor=1280x800 --no-x11'
if a.multi_monitor:
    flags += ' --virtual-monitor=1280x800'
(root / 'session.sh').write_text('''set -eu
gsettings set org.gnome.shell enabled-extensions '["d2d-review@eidrien.local"]'
gsettings set org.gnome.shell disabled-extensions '[]'
gsettings set org.gnome.shell favorite-apps '["org.eidrien.D2DReviewFirst.desktop"]'
gsettings set org.gnome.shell welcome-dialog-last-shown-version '46'
gsettings set org.gnome.desktop.notifications show-banners ''' + ('false' if a.dnd=='on' else 'true') + '''
gsettings --schemadir "$REVIEW_ROOT/data/gnome-shell/extensions/dash-to-dock-adaptive@eidrien.local/schemas" set org.gnome.shell.extensions.dash-to-dock show-icons-emblems true
gsettings --schemadir "$REVIEW_ROOT/data/gnome-shell/extensions/dash-to-dock-adaptive@eidrien.local/schemas" set org.gnome.shell.extensions.dash-to-dock show-icons-notifications-counter ''' + a.counter + '''
gsettings --schemadir "$REVIEW_ROOT/data/gnome-shell/extensions/dash-to-dock-adaptive@eidrien.local/schemas" set org.gnome.shell.extensions.dash-to-dock dock-fixed true
gsettings --schemadir "$REVIEW_ROOT/data/gnome-shell/extensions/dash-to-dock-adaptive@eidrien.local/schemas" set org.gnome.shell.extensions.dash-to-dock show-trash false
gsettings --schemadir "$REVIEW_ROOT/data/gnome-shell/extensions/dash-to-dock-adaptive@eidrien.local/schemas" set org.gnome.shell.extensions.dash-to-dock show-mounts false
gsettings set org.gnome.desktop.interface scaling-factor ''' + str(a.scale) + '''
gsettings set org.gnome.mutter dynamic-workspaces false
gsettings set org.gnome.desktop.wm.preferences num-workspaces 3
exec gnome-shell ''' + flags + (' --force-animations' if a.cpu else '') + '''
''')
script = '''set -eu
dbus-daemon --session --address="$DBUS_SYSTEM_BUS_ADDRESS" --nofork > "$REVIEW_ROOT/system-bus.log" 2>&1 &
trap 'kill $! 2>/dev/null || true' EXIT
dbus-run-session -- xvfb-run -a -s '-screen 0 1280x800x24 +extension GLX' bash "$REVIEW_ROOT/session.sh"
'''
with (root/'shell.log').open('w') as log:
    process = subprocess.Popen(['bash','-c',script],env=env,stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
    try:
        for _ in range(110):
            if (root/'result.json').exists():
                result = json.loads((root/'result.json').read_text())
                print(json.dumps(result), flush=True)
                if not result.get('pass'):
                    raise RuntimeError(result)
                break
            if process.poll() is not None:
                raise RuntimeError(f'Shell exited {process.returncode}')
            time.sleep(1)
        else:
            raise TimeoutError(str(root))
    except (RuntimeError, TimeoutError):
        print('\n'.join((root / 'shell.log').read_text(errors='replace').splitlines()[-120:]), flush=True)
        raise
    finally:
        try:
            os.killpg(process.pid,signal.SIGTERM)
            process.wait(timeout=5)
        except ProcessLookupError:
            pass
        except subprocess.TimeoutExpired:
            os.killpg(process.pid,signal.SIGKILL)
            process.wait()
