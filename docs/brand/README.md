# Rockfox 与 Camp 品牌素材

**Rockfox** 是 AI 产研组织，狐标用于组织署名。**Camp** 是个人 AI 工作台，营火标志用于产品入口和浏览器标签页。[两枚标志的定稿原图](rockfox-camp.png)为 2160 × 1080 px。

| 品牌 | 透明原图 | 浅底 SVG | 深底 SVG | 桌面图标 |
|---|---|---|---|---|
| Rockfox | [SVG](../../admin/rockfox.svg) · [1024 px PNG](rockfox/transparent/rockfox-1024.png) | [Light](rockfox/light/rockfox-light.svg) | [Dark](rockfox/dark/rockfox-dark.svg) | [ICO](rockfox/rockfox.ico) · [ICNS](rockfox/rockfox.icns) |
| Camp | [SVG](../../admin/camp.svg) · [1024 px PNG](camp/transparent/camp-1024.png) | [Light](camp/light/camp-light.svg) | [Dark](camp/dark/camp-dark.svg) | [ICO](camp/camp.ico) · [ICNS](camp/camp.icns) |

## 方形 PNG

每个目录都包含以下 **24 种边长**，单位为像素。文件名末尾是实际边长，例如 [`camp-dark-192.png`](camp/dark/camp-dark-192.png) 为 192 × 192 px。

| 透明（叠放在已有背景上） | 浅底 `#F3F0E8` | 深底 `#171A17` |
|---|---|---|
| [![Rockfox 透明](rockfox/transparent/rockfox-96.png)](rockfox/transparent/) | [![Rockfox 浅底](rockfox/light/rockfox-light-96.png)](rockfox/light/) | [![Rockfox 深底](rockfox/dark/rockfox-dark-96.png)](rockfox/dark/) |
| [Rockfox 透明](rockfox/transparent/) | [Rockfox 浅底](rockfox/light/) | [Rockfox 深底](rockfox/dark/) |
| [![Camp 透明](camp/transparent/camp-96.png)](camp/transparent/) | [![Camp 浅底](camp/light/camp-light-96.png)](camp/light/) | [![Camp 深底](camp/dark/camp-dark-96.png)](camp/dark/) |
| [Camp 透明](camp/transparent/) | [Camp 浅底](camp/light/) | [Camp 深底](camp/dark/) |

| 用途举例 | 边长（px） |
|---|---|
| 标签页、工具栏、导航 | 16、20、24、30、32、36、40、48 |
| 高分屏控件和头像 | 60、64、72、96、120、128 |
| 主屏幕图标和快捷方式 | 144、152、167、180、192 |
| 应用图标、展示和大图 | 256、384、512、1024、2048 |

## 图文组合

`left` 和 `right` 指图标在文字的哪一侧，图形本身不翻转。横排 SVG 为透明底，按**使用背景**选浅色或深色版，字标已转为路径，不需要安装字体。PNG 自带底色。上下版保留中文说明。

| 规格 | 浅色背景 | 深色背景 |
|---|---|---|
| Rockfox 图标居左 | [SVG](rockfox/layout/rockfox-horizontal-left-light.svg) · [PNG](rockfox/layout/rockfox-horizontal-left-light.png) | [SVG](rockfox/layout/rockfox-horizontal-left-dark.svg) · [PNG](rockfox/layout/rockfox-horizontal-left-dark.png) |
| Rockfox 图标居右 | [SVG](rockfox/layout/rockfox-horizontal-right-light.svg) · [PNG](rockfox/layout/rockfox-horizontal-right-light.png) | [SVG](rockfox/layout/rockfox-horizontal-right-dark.svg) · [PNG](rockfox/layout/rockfox-horizontal-right-dark.png) |
| Camp 图标居左 | [SVG](camp/layout/camp-horizontal-left-light.svg) · [PNG](camp/layout/camp-horizontal-left-light.png) | [SVG](camp/layout/camp-horizontal-left-dark.svg) · [PNG](camp/layout/camp-horizontal-left-dark.png) |
| Camp 图标居右 | [SVG](camp/layout/camp-horizontal-right-light.svg) · [PNG](camp/layout/camp-horizontal-right-light.png) | [SVG](camp/layout/camp-horizontal-right-dark.svg) · [PNG](camp/layout/camp-horizontal-right-dark.png) |
| Rockfox 上下版 | [PNG](rockfox/layout/rockfox-stacked-light.png) | [PNG](rockfox/layout/rockfox-stacked-dark.png) |
| Camp 上下版 | [PNG](camp/layout/camp-stacked-light.png) | [PNG](camp/layout/camp-stacked-dark.png) |

横排 PNG：Rockfox 2304 × 768 px，Camp 1920 × 768 px。上下版均为 1080 × 1080 px。

## 重新导出方形图标

从仓库根目录执行 `node docs/brand/export-icons.mjs`。脚本读取 `admin/` 下的两份 SVG 原稿，用项目的 Playwright Chromium 直接渲染各尺寸，并将透明图标打包为 ICO。macOS 还会通过 `iconutil` 生成 ICNS；其他平台保留已有 ICNS。脚本不改动原稿和图文组合。

首次使用需先执行 `npm ci` 和 `npx --no-install playwright install --only-shell chromium`。这些素材存放在 `docs/`，不增加网关安装包体积。
