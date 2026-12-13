const WIDTH = 2500;
const HEIGHT = 843;

export const RICH_MENU_TABS = [
  { tab: 'home', label: 'ホーム' },
  { tab: 'review', label: '要確認' },
  { tab: 'ingest', label: '取り込み' },
  { tab: 'spend', label: '支出' },
] as const;

/**
 * One row of four buttons matching assets/rich-menu.png; each opens the mini
 * app on its tab.
 */
export function buildRichMenu(liffId: string) {
  const cellWidth = WIDTH / RICH_MENU_TABS.length;
  return {
    size: { width: WIDTH, height: HEIGHT },
    selected: true,
    name: 'kakeibo-main',
    chatBarText: '家計簿メニュー',
    areas: RICH_MENU_TABS.map(({ tab, label }, index) => ({
      bounds: {
        x: Math.round(index * cellWidth),
        y: 0,
        width: Math.round(cellWidth),
        height: HEIGHT,
      },
      action: {
        type: 'uri',
        label,
        uri: `https://miniapp.line.me/${liffId}?tab=${tab}`,
      },
    })),
  };
}
