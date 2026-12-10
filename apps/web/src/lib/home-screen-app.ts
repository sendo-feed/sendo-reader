/**
 * iPhone と iPad のホーム画面のアプリ（Safari の「ホーム画面に追加」で開いた画面）か。
 * `navigator.standalone` は Apple の端末の Safari だけが持つ。Mac の Safari の Dock のアプリと
 * 分けるため、タッチの点が 2 つ以上あることも見る
 */
export function isAppleHomeScreenApp(
  navigator: Pick<Navigator, "maxTouchPoints"> & { standalone?: boolean },
): boolean {
  return navigator.standalone === true && navigator.maxTouchPoints > 1;
}
