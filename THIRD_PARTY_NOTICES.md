# 第三方组件

Meme Forge 的源代码使用 GNU General Public License v3.0。每个发行版的源码 ZIP 包含同一标签的应用源码、依赖锁文件和安装包与容器的构建脚本。[许可证正文](LICENSE)

- **npm 组件**。随包分发的 `package-lock.json` 记录依赖版本、许可证标识、下载地址和完整性校验值。各组件的版权声明与许可证位于对应的 `node_modules` 目录。前端使用的 React、React DOM、Scheduler 和 Lucide 图标随这些依赖保留许可证。[npm 公共注册表](https://www.npmjs.com/)
- **Node.js**。Windows 安装目录的 `runtime/LICENSE` 包含 Node.js 及其内置组件的声明，`runtime/node-version.txt` 记录运行时版本。容器的 `/app/node-version.txt` 记录镜像中实际使用的版本。可按该版本下载对应源码及内置组件。[Node.js 源码发行目录](https://nodejs.org/dist/) · [Node.js 容器构建脚本](https://github.com/nodejs/docker-node)
- **Sharp 和 libvips**。Sharp 使用 Apache-2.0，预编译 libvips 使用 LGPL-3.0-or-later。平台对应的 `node_modules/@img/` 包随附许可证，`versions.json` 列出 libvips 及编解码库的版本。可使用该版本的构建脚本及其依赖清单取得源码，也可在源码部署时使用自行构建的 libvips。[Sharp 源码](https://github.com/lovell/sharp/tags) · [libvips 预编译包构建脚本](https://github.com/lovell/sharp-libvips/tags) · [Sharp 编译说明](https://sharp.pixelplumbing.com/install/#building-from-source)
- **Debian 与字体**。Linux 镜像基于 Debian Bookworm，含 Fontconfig 和 Noto CJK。镜像的 `/usr/share/doc` 保留软件包的版权声明，`/app/debian-packages.txt` 列出二进制和源码包的对应版本。Noto CJK 使用 SIL Open Font License 1.1。[Debian 源码索引](https://sources.debian.org/) · [Noto CJK 源码](https://github.com/notofonts/noto-cjk)
