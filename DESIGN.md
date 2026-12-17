---
version: alpha
name: Firstcut
description: 上传素材，一句话成片。Material 3 Expressive 底座，Cinema Iris 为默认种子；令牌摘自 app/web/src/tokens.css（2026-12-18），深色与 ocean / amber / emerald 三个种子以同一套语义令牌换值，见正文。
colors:
  primary: "#553ad2"
  on-primary: "#ffffff"
  primary-hover: "#4429bf"
  neutral: "#fbf8ff"
  surface: "#ffffff"
  surface-raised: "#f5f2fb"
  ink: "#1c1b22"
  muted: "#484554"
  line: "#cac4d6"
  accent-soft: "#e5deff"
  accent-soft-ink: "#170065"
  tonal: "#e3dff9"
  tonal-ink: "#1a1532"
  tertiary: "#ffd8e6"
  tertiary-ink: "#39071d"
  media-stage: "#111015"
typography:
  display:
    fontFamily: Geist
    fontSize: 3.25rem
    fontWeight: 620
    lineHeight: 1.05
    letterSpacing: -0.03em
  heading:
    fontFamily: Geist
    fontSize: 1.25rem
    fontWeight: 620
    lineHeight: 1.3
    letterSpacing: -0.02em
  body:
    fontFamily: Geist
    fontSize: 1rem
    fontWeight: 400
    lineHeight: 1.6
  small:
    fontFamily: Geist
    fontSize: 0.8125rem
    fontWeight: 500
    lineHeight: 1.45
rounded:
  sm: 8px
  md: 12px
  lg: 16px
  xl: 20px
  sheet: 28px
  pill: 9999px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  xxl: 32px
  section: 64px
motion:
  instant:
    duration: 90ms
    timingFunction: "cubic-bezier(0.2, 0, 0, 1)"
  fast:
    duration: 150ms
    timingFunction: "cubic-bezier(0.2, 0, 0, 1)"
  standard:
    duration: 240ms
    timingFunction: "cubic-bezier(0.16, 1, 0.3, 1)"
  slow:
    duration: 340ms
    timingFunction: "cubic-bezier(0.16, 1, 0.3, 1)"
  exit:
    duration: 180ms
    timingFunction: "cubic-bezier(0.4, 0, 1, 1)"
components:
  page:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
  panel:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.xl}"
    padding: 24px
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.small}"
    rounded: "{rounded.pill}"
    padding: 12px
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
    textColor: "{colors.on-primary}"
    typography: "{typography.small}"
    rounded: "{rounded.pill}"
    padding: 12px
  chip-selected:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.accent-soft-ink}"
    typography: "{typography.small}"
    rounded: "{rounded.pill}"
    padding: 8px
  media-stage:
    backgroundColor: "{colors.media-stage}"
    textColor: "{colors.on-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: 16px
  caption:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.muted}"
    typography: "{typography.small}"
    rounded: "{rounded.sm}"
    padding: 8px
  divider:
    backgroundColor: "{colors.line}"
    textColor: "{colors.muted}"
    typography: "{typography.small}"
    rounded: "{rounded.sm}"
    padding: 4px
  tonal-panel:
    backgroundColor: "{colors.tonal}"
    textColor: "{colors.tonal-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.xl}"
    padding: 24px
  tertiary-note:
    backgroundColor: "{colors.tertiary}"
    textColor: "{colors.tertiary-ink}"
    typography: "{typography.small}"
    rounded: "{rounded.md}"
    padding: 12px
---

## Overview

Firstcut 是干活的工具，不是营销页：打开直接进工作台，上传和一句话输入就是首屏，
不放全屏 hero、不堆规格条。视觉从剪辑本身长出来，Cinema Iris 的紫是放映厅里
那点光，媒体画面永远压在近黑的 media-stage 上，界面其余部分保持安静。

## Colors

默认种子 Cinema Iris：primary `#553ad2` 只给主行动和焦点，accent-soft 给选中态，
tertiary 粉只做少量点缀。另有三个种子共用同一套语义令牌：ocean `#006678`、
amber `#8e4921`、emerald `#1a6b50`；深色默认底 `#131218`、主行动 `#c8bfff`
配深字 `#270095`。换种子只换令牌值，不改组件。状态色 ok / warn / bad 只表达状态，
不参与装饰。

## Typography

一家无衬线走天下：Geist，中文回退 PingFang SC / Noto Sans SC。等宽 Geist Mono
只出现在代码、时间码这类真需要对齐的地方，不拿来装饰数字。正文三档：heading、
body、small，靠字重和颜色分层，不发明中间字号；display 只给真正的页面大标题，
字距收紧。界面标签用正常大小写，不用全大写小标签压在标题上方。

## Layout

8px 间距基底（4 / 8 / 12 / 16 / 24 / 32 / 48 / 64）。内容宽两档：窄 800px、
宽 1180px。分组靠留白和 1px 分隔线，不套卡中卡；一个区块最多一个主按钮，
模式切换用分段控件或标签页，不摆一排描边按钮。

## Shapes

M3 Expressive 的大圆角：控件 pill，面板 20px，底部 sheet 28px。气泡用不对称
圆角区分说话方（用户 24 24 6 24，studio 6 24 24 24），这是产品自己的记号，
不要在别处滥用。玻璃面 backdrop 模糊 18px，强档 26px；系统要求降低透明度时
退回实色面。

## Motion

一种动效语言：减速落位、不回弹，离开比到达快。按压 90ms，颜色和小状态 150ms，
常规进出 240ms，大表面 340ms，退出 180ms。只动 transform / opacity / clip-path，
不用 transition: all；尊重 prefers-reduced-motion。

## Components

主按钮 pill 形、primary 底白字，hover 压深一档。选中 chip 用 accent-soft 底
配 accent-soft-ink 字，不加描边。面板用 surface-raised 平铺，不叠阴影套娃；
阴影只有两档，浮层才用第二档。视频和图片一律坐在 media-stage 近黑底上，
字幕和控件压在画面上时用半透明深底保证可读。

## Do's and Don'ts

Do 让层级来自字号、字重和留白；Do 每个新页面先问它是不是工作台，是就直接进内容。
Don't 在标题上方放 eyebrow 小标签或装饰徽章；Don't 编号式装饰标题、假 LIVE 点；
Don't 新增第四个种子色或第二个强调色；Don't 把导出的主题文件手改了又不回写本文件，
DESIGN.md 是源头，tokens.css 是它的实现。
