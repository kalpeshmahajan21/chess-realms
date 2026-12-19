/** Things only the Android and iOS apps need. On the website every function here does nothing. */
import { isNativeApp } from './device.ts';

/** Android back button: close whatever is open, pause a running match, or leave the app from the menu. */
export async function registerBackButton(handle: () => boolean) {
  if (!isNativeApp()) return;
  const { App } = await import('@capacitor/app');
  await App.addListener('backButton', () => {
    if (!handle()) void App.minimizeApp();
  });
}

/** Save a screenshot: web views cannot download files, so the apps open the system share sheet instead. */
export async function shareScreenshot(dataUrl: string, name: string): Promise<boolean> {
  const [{ Filesystem, Directory }, { Share }] = await Promise.all([import('@capacitor/filesystem'), import('@capacitor/share')]);
  const file = await Filesystem.writeFile({ path: name, data: dataUrl.split(',')[1], directory: Directory.Cache });
  try {
    await Share.share({ title: 'Chess Realms', files: [file.uri] });
    return true;
  } catch {
    return false; // The player closed the share sheet.
  }
}
