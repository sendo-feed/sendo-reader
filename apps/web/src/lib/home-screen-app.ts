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

/**
 * ホーム画面のアプリで、OS の「戻る」に任せる左端の帯の幅（CSS の px）。
 * iOS の左端からの「戻る」は、画面の端から 20pt ほどの中で始めた指で動く。ホーム画面のアプリは
 * 拡大しないので 1pt ＝ 1px で、指の当たる位置のぶれを見込んで少し広く取る
 */
export const SYSTEM_BACK_EDGE = 24;

/**
 * x（画面の左からの位置）で触れ始めた指を、OS の「戻る」に任せるか。帯は幅より小さい x だけ。
 * OS の「戻る」と記事のスワイプの両方が動くと、2 回戻ろうとする
 */
export function leavesToSystemBack(x: number, homeScreenApp: boolean): boolean {
  return homeScreenApp && x < SYSTEM_BACK_EDGE;
}
