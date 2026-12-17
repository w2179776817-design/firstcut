# 第三方说明

本仓库自有代码以 MIT 发布（见 LICENSE）。以下第三方内容保留各自的许可证：

- **Geist 字体**：SIL Open Font License 1.1，全文见 `app/web/public/licenses/Geist-OFL.txt`。字体文件不随仓库分发，由 npm 依赖 `@fontsource-variable/geist` 与 `@fontsource-variable/geist-mono` 在构建前复制到 `app/web/public/fonts/`。
- **站点图标**（`app/web/public/icon.svg`）：本仓库自有，随代码以 MIT 发布。
- **Phosphor Icons**：MIT，见 `app/web/public/licenses/Phosphor-Icons-MIT.txt`。
- **React Photo Album**：MIT，见 `app/web/public/licenses/React-Photo-Album-MIT.txt`。
- **Glassy Liquid**：MIT，见 `app/web/public/licenses/Glassy-Liquid-MIT.txt`。
- **character-ocean**（首页鱼群动画改编自该开源项目）：MIT，见 `app/web/public/licenses/character-ocean-MIT.txt`。
- **npm 依赖**：版本由 `app/package-lock.json` 固定，各包许可证以其发布内容为准。注意 `ffmpeg-static` / `ffprobe-static` 只是下载器，FFmpeg 本身是 LGPL/GPL 软件；本仓库不分发 FFmpeg 二进制，默认安装方式（`--ignore-scripts`）使用系统 FFmpeg。
- **外部服务**：语言/图像模型、小云雀与 Seedance 视频生成、剪映草稿格式分别受对应服务商与产品的条款约束，本仓库不包含任何供应商凭据。
- **字幕字体**：默认按名称使用系统安装的 Noto Sans/Serif CJK，可用 `STUDIO_FONT_SANS` / `STUDIO_FONT_SERIF` 改成你有权使用的字体。
