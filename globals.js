import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');
Gio._promisify(Gio.File.prototype, 'replace_contents_async', 'replace_contents_finish');

export async function update_stylesheet_and_reload_style(extensionInst) {
    try {
        const baseFile = extensionInst.dir.get_child('stylesheet-base.css');
        const [rawContents] = await baseFile.load_contents_async(null);

        const text = new TextDecoder().decode(rawContents);
        const moddedText = text.replace(/\{\{(.+?)\}\}/g, (match) => {
            const settingName = match.replace(/[{}]/g, '');
            return extensionInst.extSettings.get(settingName);
        });

        const stylesheetFile = extensionInst.dir.get_child('stylesheet.css');
        const bytes = new TextEncoder().encode(moddedText);

        await stylesheetFile.replace_contents_async(
            bytes,
            null, // etag
            false, // make_backup
            Gio.FileCreateFlags.REPLACE_EXISTING,
            null // cancellable
        );

        Main.loadTheme();
    } catch (error) {
        console.error(`update_stylesheet_and_reload_style failed: ${error.message}`);
    }
}