<div align="center">
  <img src="public/favicon.svg" alt="Meme Forge 图标" width="88" />

  # Meme Forge

  自托管的表情包创作工作台。用自己的生图模型制作静态表情、GIF 和微信投稿物料。

  [下载发行版](https://github.com/CyrilPeng/MemeForge/releases/latest) · [快速上手](#快速上手) · [更新日志](CHANGELOG.md) · [GPL-3.0-only](LICENSE)
</div>

## 功能亮点

- **角色与静态表情**。上传角色参考图，保存和切换定妆版本，逐张或用宫格生成 8、16、24 张表情。保留生图原稿，可重裁、替换或重绘。
- **逐张设计 GIF**。用一句动作描述或四段分镜驱动每张表情，默认 8 帧，最高 16 帧。支持小批量试跑、逐帧查看、调整时长和替换单帧。
- **微信投稿**。一键补齐本套主题的横幅、封面和聊天图标，可加做赞赏图，通过预检查找尺寸、命名、体积和缺项问题。
- **字幕与导出**。使用运行工作台的设备上已安装的字体。可按单张、选中项或整套调整字幕并预览，按编号和标签下载通用素材。
- **作品管理**。草稿自动保存，生成任务可续跑。可用 ZIP 移交单套作品、通过 WebDAV 同步，或从回收站恢复。

<details>
<summary>章节目录</summary>

- [下载安装](#下载安装)
- [快速上手](#快速上手)
- [接入模型](#接入模型)
- [微信投稿与导出](#微信投稿与导出)
- [备份、同步与升级](#备份同步与升级)
- [常见问题](#常见问题)
- [开发与发布](#开发与发布)
- [致谢与许可证](#致谢与许可证)

</details>

## 下载安装

在同一个发行版中选取所需附件。工作台面向个人或受信小组，同一实例共用作品库和模型连接。[查看发行版](https://github.com/CyrilPeng/MemeForge/releases/latest)

| 平台 | 文件 | 启动方式 |
| --- | --- | --- |
| Windows x64 | `MemeForge-<版本>-windows-x64-setup.exe` | 安装后从开始菜单打开 Meme Forge |
| Linux amd64 | `compose.yaml` | 安装 Docker 和 Compose 后，在文件所在目录启动服务 |
| 源码 | `MemeForge-<版本>-source.zip` | 包含同一标签的应用源码、锁文件及构建脚本 |
| 校验 | `SHA256SUMS.txt` | 列出同一发行版附件的 SHA-256 校验值 |

### Windows x64

1. 下载发行版的安装包和 `SHA256SUMS.txt`。安装包目前未签名，可用 PowerShell 执行 `Get-FileHash .\MemeForge-0.1.0-windows-x64-setup.exe`，将结果与清单核对。
2. 安装完成后从开始菜单打开 **Meme Forge**。内置 Node.js 和图像处理依赖，桌面启动器会在浏览器中打开工作台。
3. 从系统托盘重新打开工作台、查看日志或退出。下次启动会尝试复用上次的回环端口。端口被占用时，从托盘打开新地址。

### Linux Docker Compose

1. 在服务器上安装支持 `docker compose` 的 Docker。下载发行版的 `compose.yaml` 到固定的部署目录。
2. 私有 GHCR 镜像需要访问权限。用具有仓库访问权限的 GitHub 账号执行下面的登录命令，密码使用有 `read:packages` 权限的个人访问令牌（classic）。[GHCR 登录说明](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)
3. 在部署目录启动，并检查容器状态。

```sh
docker login ghcr.io -u YOUR_GITHUB_USERNAME
docker compose up -d --wait
docker compose ps
```

Compose 已固定该版镜像的摘要，默认绑定宿主机的 `127.0.0.1:8787`。同机打开工作台即可。远程服务器可通过 HTTPS 反代访问，或用 SSH 转发后连接本机地址。

```sh
ssh -N -L 8787:127.0.0.1:8787 user@your-server
```

[打开本机工作台](http://127.0.0.1:8787/)

#### 域名和登录

将 HTTPS 反代指向 `127.0.0.1:8787`，保留原始 `Host`。在 `compose.yaml` 同级创建 `.env`。

```dotenv
MEME_FORGE_PUBLIC_ORIGIN=https://studio.example.com
MEME_FORGE_AUTH_USERNAME=your-user
MEME_FORGE_AUTH_PASSWORD='replace-with-your-password'
```

内置登录保护页面、素材和 API。密码含美元符号、井号或空格时，可用单引号包住。更新凭据后执行 `docker compose up -d --force-recreate --wait`。

反代已保护整个站点时，可设置 `MEME_FORGE_PROXY_AUTH=true` 和 `MEME_FORGE_TRUSTED_PROXY_IP` 并留空内置登录两项。填写工作台实际看到的反代 IP。使用内置登录时也可配置可信反代 IP，并让反代用核实过的客户端地址覆盖 `X-Real-IP`，以便对每个客户端限制错误登录次数。

## 快速上手

**第一次使用**。在「我的表情包」中新建一套纯文字表情，就能在本机生成 PNG、GIF 和微信物料。已有作品可以直接「导入 ZIP」。要创作图像角色，先连接生图服务。

1. **确定方案**。新建表情包，手动填写清单，或让 LLM 规划后点击「应用这个方案」。草稿会随作品保存，点击「保存清单」后生效。
2. **锁定角色**。上传最多 3 张 PNG、JPEG 或 WebP 参考图，每张最多 8 MB。生成定妆候选并选用满意的版本，再开始整套静态生图。
3. **制作静态表情**。生成后在单张详情中裁切、换图或重绘。质检会提示空白画面、疑似裁断和高度重复。
4. **让表情动起来**。在已有静态图上写一句动作，或为每张填写起手、动作、强调和回环。可以先选 2–3 张试跑，再沿用试跑参数。AI 分镜默认 8 帧、循环 1 秒，可选 4、12、16 帧和循环总时长。
5. **预检并导出**。生成需要的上架物料，选择通用 ZIP、微信静态 PNG 或微信动态 GIF。通用包支持只下载已完成或已选中的素材。

只做一个 GIF 时，打开侧栏的「单张动图」。下一张失败、取消或服务重启后，仍可下载上一张成功的动图。重试按钮旁的估算对应失败的原任务，而不是当前表单；会复用已保存的底图和分镜，AI 逐帧模式会重新绘制全部动作帧。

## 接入模型

在「模型连接」填写基础地址、模型 ID、API Key 和协议。OpenAI 兼容地址通常填到 `/v1`。先用「测试连接」检查模型列表，再用文生图、参考图编辑或创作方案试跑确认输出。

| 配置 | 协议 | 用途 |
| --- | --- | --- |
| 生图 | OpenAI Images Generations / Edits，兼容 Chat Completions 生图 | 定妆、静态表情、分镜和主题物料。编辑接口传入角色参考图 |
| LLM（可选） | OpenAI Chat Completions、OpenAI Responses、Anthropic Messages | 对话规划、起草清单和自动补齐分镜 |
| GIF（可选） | 自定义同步接口 | 由兼容服务返回 GIF，供工作台统一尺寸和帧数 |

- LLM 可以留空。图像创作支持手填清单和动作，纯文字排版使用本机字体。
- 网关明确允许免密钥访问时，可在 `127.0.0.1`、`localhost` 或 `[::1]` 地址留空密钥。模型地址相对于运行 Meme Forge 的设备。
- 在容器中，同一 Docker 网络的网关可用服务名访问。宿主机网关可通过 `host.docker.internal` 访问，服务需监听容器可达的地址。按网关要求配置密钥。
- 生成和续跑前会列出目标与模型调用估算。例如从一次宫格切换为八次逐张生图，旧确认会失效；核对新估算并再次确认后才会请求模型。估算是请求次数，不是账单金额，用量见生成记录。
- 「模型连接」只保存本窗口修改的字段。若两处改了同一字段，请选择采用最新值或保留本次修改，再保存。换到不同服务源时，旧密钥不会随地址迁移；已保存的模型密钥和代理地址不会回显。
- 项目内的 AI 逐帧和分镜需要能接收参考图的生图服务。使用 Images 协议且关闭 Edits 时，可选不调用生图服务的本地轻动效。

<details>
<summary>模型兼容选项与原生 GIF 协议</summary>

高级设置可调整 JSON 输出、参考图编辑、`background=transparent`、尺寸、质量、Token 字段名和 JSON 附加参数。Images 支持 `data[].b64_json` 与 `data[].url`，Chat Completions 生图也可读取消息里的图片 URL。网关不识别尺寸、画质或背景参数时，可留空对应字段或关闭显式背景选项。角色一致性优先依靠参考图。

Anthropic 使用 Messages 协议和版本头，可在高级设置调整版本。出站代理仅用于服务端调用模型和下载生成的图片。

原生 GIF 接口接受同步 POST JSON。仅与生图服务同源（协议、主机和端口相同）时复用生图密钥；不同源的回环接口不携带该密钥。模型请求请填写最终地址，不依赖重定向。

```json
{
  "model": "你的模型",
  "prompt": "动画描述",
  "reference_image": "data:image/png;base64,...",
  "frames": 8,
  "frame_duration_ms": 150,
  "width": 240,
  "height": 240
}
```

响应的 `data[].b64_json` 或 `data[].url` 应指向 2–60 帧 GIF。超过 16 帧的响应会抽取到 16 帧并保留循环总时长。

</details>

## 微信投稿与导出

新建作品时开启「微信表情专辑」，或在已有作品的「上架物料」切换。整套静态表情可同时补齐缺少的物料，也可以单项重做。图像专辑的封面、图标和赞赏图会参考本套成品的笔触、配色及主题，纯文字专辑使用本地排版。

| 文件 | 尺寸 | 用途 |
| --- | --- | --- |
| `main/01.png` 或 `main/01.gif` | 240×240 | 主表情，体积上限 500 KB |
| `thumb/01.png` | 120×120 | 静态缩略图 |
| `banner.png` | 750×400 | 必备横幅，彩色实底、无文字，体积上限 500 KB |
| `cover.png` | 240×240 | 必备封面，透明背景、正面半身或全身，体积上限 500 KB |
| `icon.png` | 50×50 | 必备聊天图标，透明背景、角色正面头像，体积上限 100 KB |
| `thanks-guide.png` | 750×560 | 可选赞赏引导图 |
| `thanks.png` | 750×750 | 可选赞赏致谢图 |

微信专辑名最多 8 字。含中文的单张含义词最多 4 字，同套须唯一。通用 ZIP 以 `01-收到.gif` 这类名称保存，微信 ZIP 的主图和缩略图按数字编号。两种清单都列出含义词或标签与实际文件的对应关系。

新建图像表情默认保留无字原稿。使用「下载字幕设置」选择位置、字体、字号及描边，可保存单张或整套默认。工作台缩略图展示无字幕画面，下载预览使用当前字幕设置。容器已包含 Noto CJK，工作台也可通过系统字体列表查找已安装的字体。

预检、预览与素材 ZIP 使用同一作品版本。另一窗口改了图或字幕后，点「载入最新版本并重新预检」，检查新预览，再下载。

在「微信上架预检」切换静态和动态投稿目标，定位缺失项、命名和格式问题。可为超限 GIF 预览压缩前后的画面及实际体积。[微信表情制作规范](https://sticker.weixin.qq.com/cgi-bin/mmemoticon-bin/readtemplate?t=guide/index.html#/makingSpecifications#specifications_stickers)

## 备份、同步与升级

### ZIP 备份和恢复

按接收方需要的内容选包。导入会新建作品，不覆盖原作品；单份 ZIP 最大 256 MB。

| 用途 | 选择 | 包含什么 |
| --- | --- | --- |
| 只分享几张 | 下载已选 | 所选成品、缩略图、编号、标签及文案；不含创作提示词、分镜或未选项。导入后其余位置是新建的待创作项。 |
| 交付整套成品 | 通用素材包 / 微信投稿 ZIP | 成品、随包清单及对应物料。已嵌入的字幕随图保留；旧包未记录字幕来源时也保留原像素，避免叠字。 |
| 移交可继续编辑的作品 | 作品库「备份工程」或导出中的「完整工程备份」 | 清单、草稿、参考图、原稿、历史版本、分镜、字幕设置和作品记录，不含连接密钥。 |

完整备份会先等待当前标签页对该作品的草稿写入。若编辑器提示仅在本标签暂存，请保留页面，恢复连接或解决草稿冲突后再备份。

### WebDAV 同步

在「我的表情包 → WebDAV 同步」填写服务地址、账号、密码、目录和设备名，然后选择要同步的作品。两端使用同一目录。服务需支持文件及目录读写、强 ETag 和条件写入，连接测试会验证并发更新保护。

同步包含已保存的清单、素材和版本、分镜、字幕及回收站状态。发生冲突时可保留两份或选择一个版本。未发布的清单草稿、模型连接、凭据、对话、任务及用量保存在本机。云端素材按 SHA-256 去重，续传可以复用已上传文件。已同步的本机素材若丢失或损坏，工作台会用上次同步记录校验云端副本，只修复对应文件，不回退本机清单。

**远端已删除**时，普通同步或批量同步不会直接清除本机作品。要保留草稿和对话，选「保留两份」先另存本机副本；「接受云端删除」会移除该作品的本机数据。云端删除记录会将作品从目录中移除，不会物理擦除 WebDAV 中的历史版本或共享素材。

### 数据目录与升级

| 运行方式 | 数据位置 | 升级步骤 |
| --- | --- | --- |
| Windows 安装版 | `%LOCALAPPDATA%\Meme Forge\data` | 从托盘退出后运行新版安装包，可覆盖安装 |
| Docker Compose | Compose 卷 `meme-forge-data`，容器内挂载到 `/data` | 在同一部署目录替换新版 `compose.yaml`，执行 `docker compose pull` 和 `docker compose up -d --wait` |
| 源码运行 | `.data/`，或 `DATA_DIR` 指定位置 | 更新源码和依赖后重新构建网页和启动服务 |

切换版本前可备份工程或整个数据目录。数据目录包含作品、历史、配置和连接密钥，请像管理凭据一样保管目录备份。Windows 的 `startup.log` 位于 `data` 的上一级。

## 常见问题

### 作品库提示有作品待恢复怎么办？

其他健康作品仍可编辑。先备份数据目录；已有完整工程 ZIP 时可直接导入为独立作品。若要恢复原作品编号，请在停服后从可信备份还原对应作品目录，再启动工作台。不要删除索引或用空清单覆盖原件。

### 为什么参考图试跑能成功，批量表情仍需要返工？

不同模型的参考图一致性和分镜能力不同。先锁定定妆，在少量表情上试跑，遇到空图、切边或重复画面可单独重裁、替换或重绘。纯白背景会按连通区域处理，复杂有色背景优先使用模型的透明输出。

### 服务重启后怎么继续生成？

工作台会自动重连，已完成素材会保留。重新进入作品或「生成记录」，点击任务的「续跑未完成项」。修改过清单或定妆时，按当前作品的内容重新选择要生成的素材。

### Docker 启动后访问不到工作台怎么办？

先执行 `docker compose ps` 与 `docker compose logs`。默认端口仅绑定宿主机回环地址。通过域名访问时检查 `MEME_FORGE_PUBLIC_ORIGIN`、登录凭据、转发端口和 `Host`。

## 开发与发布

源码开发需要 Node.js 22.12 或更新版本。工作台前端使用 React、TypeScript 和 Vite，服务端使用 Express 和 Sharp。

```sh
npm ci
npm run dev
```

前端位于 `127.0.0.1:5173`，API 默认位于 `127.0.0.1:8787`。可复制 [环境变量示例](.env.example) 为 `.env` 提供初始配置。运行 `npm run build` 后，可用 `npm start` 通过同一个端口运行生产工作台。

```sh
npm run check
npm run format:check
npm test
npm run build
npm run test:browser
```

浏览器验收直接访问刚构建的网页，使用临时数据目录、独立浏览器配置及回环模拟服务，不读取日常工作台或调用真实模型。默认查找已安装的 Edge、Chrome 或 Chromium，也可用 `BROWSER_PATH` 指向浏览器可执行文件的绝对路径。

**调用生成 API 的客户端**：先用任务参数请求 `POST /api/projects/:id/estimate`，将返回的模型、目标及各类调用次数交给用户确认，再用相同参数和 `estimateId` 请求 `POST /api/projects/:id/jobs`。续跑先请求 `POST /api/projects/:id/jobs/:jobId/resume/estimate`，再向相邻的 `/resume` 提交 `{estimateId}`。返回 409 且带有新估算时，重新展示并等待确认，不要自动重试。无需调用模型的纯本地任务可继续使用原提交方式。

GitHub Actions 在提交到 `main` 和 PR 上校验源码。手动运行「Meme Forge 发行版」可构建并下载两个平台的验证产物。正式发版先同步更新 `package.json`、`package-lock.json` 和 [更新日志](CHANGELOG.md)，提交后推送匹配的版本标签。

```sh
git tag -a v0.1.0 -m "Meme Forge v0.1.0"
git push origin v0.1.0
```

版本标签触发 GitHub Actions 构建 Windows 安装包、试装与覆盖安装，再验证 Linux 镜像和容器重建。通过后推送 GHCR 镜像，按标签从更新日志读取发版说明，核对附件摘要后发布 GitHub Release。提交使用约定式格式和中文描述，例如 `fix(export): 修正微信缩略图命名`。

## 致谢与许可证

创作流程参考 [Emojis-AI](https://emojis-ai.com/)。

Meme Forge 源码采用 GNU General Public License v3.0 only。发行版提供同标签的应用源码与构建脚本。[许可证](LICENSE) · [第三方组件声明](THIRD_PARTY_NOTICES.md)
