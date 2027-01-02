# Meme Forge 测试与发布验收

2027-01-03 · 源码基线 `e8098e8` · [开发指南](DEVELOPMENT.md) · [安装和操作](../README.md) · [源码校验](../.github/workflows/ci.yml) · [发行工作流](../.github/workflows/release.yml)

本页面向桌面和自托管完整工作台。`MF-01` 至 `MF-25` 是本文的验收编号，便于在问题、评审和发布记录中引用。自动用例以仓库中的测试文件和浏览器用例名为准。表内描述的是预期行为，实际通过情况需要对应提交的运行记录。标有「建议补验」的步骤目前没有完整自动化覆盖。

[执行顺序](#执行顺序) · [定向复现](#定向复现) · [本地与版本](#本地创作与版本) · [模型与任务](#模型与任务) · [动图与质检](#动图质检与返工) · [交付与恢复](#交付与数据恢复) · [浏览器](#浏览器工作流) · [部署](#部署与发行) · [升级与回退](#升级与回退演练)

## 执行顺序

### 准备隔离环境

- 从仓库根目录执行。使用 Node.js 22.13 以上的 22 LTS 或 24 LTS。与 CI 对齐优先用 22，Linux 准备 Noto CJK，浏览器回归需要本机 Chromium、Chrome 或 Edge。
- 开发实例按[首次验证步骤](DEVELOPMENT.md#启动与第一次验证)使用全新的 `DATA_DIR`。测试使用合成素材、空配置和回环模拟服务。不要使用日常工作区、真实模型密钥、真实用户作品或生产同步目录。测试不需要平台账号。
- [Node 测试辅助模块](../tests/helpers.mjs) 提供临时目录、`fixture`、回环服务和估算后提交的客户端。[合成样例](../tests/sticker-fixtures.mjs) 可构造旧工程和分镜。[浏览器夹具](../tests/browser/fixture.mjs) 单独设置数据目录、下载目录和浏览器配置，隔离模型请求。不要把回环测试成功写成第三方服务实测结果。
- 以下命令供开发与 CI 使用。`npm ci` 会按锁文件重装依赖，`tsc -b` 可写入构建信息，网页构建会更新 `dist/`。已有依赖时，单独核对用例名和版本可使用后文的 `--list` 和无参数版本检查。

### 与 CI 对齐

[脚本定义](../package.json) 和 [CI 步骤](../.github/workflows/ci.yml) 按下列顺序校验。后两项浏览器测试前需要有可用浏览器。`npm run build` 在这里生成测试所用的网页。公开发行安装包与容器镜像仅由 GitHub Actions 基于提交构建。

```sh
node --version
npm ci
npm run check
npm run format:check
npm test
npm run build
npm run test:browser -- --self-test
npm run test:browser
```

| 观察点 | 通过条件与常见误判 |
| --- | --- |
| 类型与格式 | `check` 调用 `tsc -b`，范围见 [tsconfig.json](../tsconfig.json)。`format:check` 检查 `src`、`server`、`shared`、`tests`、Vite 配置和 HTML，不覆盖 Markdown、部署脚本或工作流 |
| Node 回归 | `npm test` 调用 `node --test --test-concurrency=1 tests/*.test.mjs`。逐项核对失败、取消和跳过情况。它不包含 `tests/browser/` |
| 浏览器驱动 | [自检](../tests/browser/self-test.mjs) 用临时静态页检查输入、焦点、请求拦截、取消和异常捕获。自检通过仅说明驱动可用 |
| 产品交互 | [浏览器入口](../tests/browser/workspace.mjs) 加载已构建网页，逐例输出 `PASS` 或 `FAIL`，最后汇总。只检查 `dist/index.html` 存在，无法识别陈旧产物。复验前确保网页来自当前提交 |
| 流水线 | 推送 `main`、PR、手动运行及发行工作流调用均可触发 CI。全部通过后上传 `meme-forge-web`。网页产物不能替代平台安装验收 |

### 定向复现

可以直接用 Node 运行一组相关文件或按测试名筛选。参数放在文件路径之前。以下命令分别覆盖任务确认与落盘、单张 GIF 恢复、工程交付与同步。按改动选择，修复后再跑全量。

```sh
node --test --test-concurrency=1 tests/generation-quote.test.mjs tests/job-durability.test.mjs tests/suite-recovery.test.mjs
node --test --test-name-pattern="重启|重试" tests/quick-gif.test.mjs
node --test --test-concurrency=1 tests/project-import.test.mjs tests/delivery-integrity.test.mjs tests/webdav-sync.test.mjs
```

列出浏览器用例无需启动浏览器。`--case` 可重复传入不同名称。运行指定用例需要先完成网页构建。如果自动查找失败，将 `BROWSER_PATH` 设为已安装浏览器的可执行文件绝对路径，见 [驱动实现](../tests/browser/chromium.mjs)。

```sh
node tests/browser/workspace.mjs --list
npm run test:browser -- --case draft-backup --case estimate-stale --case design-conflict
npm run test:browser -- --case gif-position --case export-revision --case caption-merge
```

## 验收索引

先按改动选择下表中的失败分支，再核对正常路径。浏览器用例名可直接传给 `--case`，`MF-xx` 编号不能传给测试脚本。

### 本地创作与版本

| 编号 | 前置与操作 | 通过条件 | 现有依据 |
| --- | --- | --- | --- |
| MF-01 | 空工作区，不配置模型。新建 8 张纯文字微信专辑，整套生成静态和必需物料，再用普通动图任务制作轻动效。关闭视觉和返工，执行仅质检 | 跳过定妆，PNG 与 GIF 可解码，任务调用数为零，微信动态预检可通过。导出、回导再重启仍保留作品 | [工作流](../tests/workflow.test.mjs)、[微信模式](../tests/wechat-mode.test.mjs)、[部署检查](../deploy/check-deployment.mjs) |
| MF-02 | 新建 9、48 张专辑，尝试 3、49 和非整数，导入自定义数量素材包 | 合法数量和编号保留，越界请求返回 400。通用创作与微信预检分开判断，25 张作品不能被截为 24 张 | [数量边界](../tests/sticker-count.test.mjs)、[导出规则](../server/export.mjs) |
| MF-03 | 输入未完成草稿后立即切换作品、备份或断线。另一窗口先保存，再用旧版本和缺版本请求保存清单与分镜 | 最后输入只写回原作品。未确认草稿阻止备份，冲突保留双方输入。旧清单返回 409，缺少清单版本返回 428 | [草稿队列](../tests/plan-draft-queue.test.mjs)、[作品生命周期](../tests/project-lifecycle.test.mjs)、[持续编辑](../tests/workspace-continuity.test.mjs) |
| MF-04 | 锁定角色，保存资料和参考图，从角色库创建新系列并起草清单。生成新定妆候选，再采用和切回 | 系列复制所选素材，起草仅传所选图片及历史摘要。新候选不覆盖当前版本，切回时找回匹配的静态图、GIF 与物料 | [角色库](../tests/characters.test.mjs)、[工作流](../tests/workflow.test.mjs) |
| MF-05 | 复制作品，把副本移入回收站，重启并恢复。用夹具模拟损坏清单、删除提交失败和同目录第二进程 | 副本独立持有定妆和参考图，成品需另做。坏清单保留原件并隔离，健康作品可读。索引提交失败能回滚或重启恢复。第二进程被拒绝，原进程退出后可重新持锁 | [存储](../tests/storage.test.mjs)、[作品生命周期](../tests/project-lifecycle.test.mjs)、[服务进程](../tests/service-lifecycle.test.mjs) |

**MF-01 手工复核建议**。在「我的表情包」保留原作品，打开「单张动图」上传合成静态图，选择界面中的「整图预览动效」。确认无需配置模型也能下载。回到原作品，核对专辑的动图计数和生成记录没有被这次独立操作替换。此项用于确认完整工作台可以独立使用。

### 模型与任务

| 编号 | 前置与操作 | 通过条件 | 现有依据 |
| --- | --- | --- | --- |
| MF-06 | 用两个窗口改不同字段，再竞争同一字段、切换配置、清除密钥、换源试跑 | 独立修改合并，冲突需选择。同源可保留密钥，换源不沿用。试跑只带目标服务参数，不改变已保存配置。错误与响应不回显密钥和代理凭据 | [配置合并](../tests/settings-merge.test.mjs)、[多配置](../tests/model-profiles.test.mjs)、[试跑凭据](../tests/settings-trial-key.test.mjs) |
| MF-07 | 回环模拟三种规划协议、Images 生成与编辑、Chat 生图、原生 GIF。返回截断 JSON、普通文字、图片 URL 或重定向 | 请求格式与所选协议一致，参考图编辑用 multipart。截断保留用量并拒收片段，普通文本不能当图片。模型请求不自动跳转，结果下载不带模型密钥 | [模型协议](../tests/providers.test.mjs)、[配置合并](../tests/settings-merge.test.mjs)、[完整流程](../tests/pipeline.test.mjs) |
| MF-08 | 先估算再切换目标、配置或采用新稿，提交旧确认。关闭参考图能力，只提供参考图定妆或发起 AI 逐帧 | 缺失或失效的模型调用确认被拒绝，不创建有效新任务且无模型请求。缺少必需参考能力时停止。可按文字降级的任务先展示提示与新估算 | [估算一致性](../tests/generation-quote.test.mjs)、[完整流程](../tests/pipeline.test.mjs) |
| MF-09 | 一个普通批次完成部分目标后注入写盘失败、取消或服务中断。重启后两次并发续跑同一中断记录 | 写盘重试不重放模型调用，成功项保留。重启不自动调用。重复续跑只产生一条后继任务，剔除已补齐目标。主动取消不转为中断续跑 | [任务持久化](../tests/job-durability.test.mjs)、[持续编辑](../tests/workspace-continuity.test.mjs)、[服务进程](../tests/service-lifecycle.test.mjs) |
| MF-10 | 试做定妆，手动采用，再试做样张并补齐。模拟调用上限不足、宫格超时、429、等待中取消及部分动图失败 | 超限时不入队。试做重试只补原失败项，已保存分镜可复用。整组重试不再拆成逐格重试，按 `Retry-After` 退避，可取消，其他作品本地任务仍能推进 | [整套创作](../tests/suite.test.mjs)、[整套恢复](../tests/suite-recovery.test.mjs)、[自适应队列](../tests/adaptive-queue.test.mjs) |

### 动图、质检与返工

| 编号 | 前置与操作 | 通过条件 | 现有依据 |
| --- | --- | --- | --- |
| MF-11 | 锁定定妆后用同一有效 PNG 分别做本地、分镜、逐帧和原生 GIF。切换 8、16 帧，模拟重复画面和伪 GIF | 本地零绘制，分镜按张请求，逐帧按帧请求。相同分镜总时长不因增加帧数翻倍。解码核对 240×240、帧数、时长与循环，失败保留旧稿 | [完整流程](../tests/pipeline.test.mjs)、[动作与版本](../tests/workflow.test.mjs)、[编码实现](../server/images.mjs) |
| MF-12 | 独立动图先成功一次，下一次在底图完成后中断、取消或失败。更改表单后重开窗口，重试原任务 | 上次成功结果仍可取。复用已存底图和分镜，按原任务与当前配置重新估算。AI 逐帧末帧失败后重试全部帧。仅新成功结果替换上一份 | [单张动图](../tests/quick-gif.test.mjs)、[请求辅助函数](../tests/helpers.mjs) |
| MF-13 | 先只调时长，再平移多帧、替换一帧或重绘。测试越界、同帧同时替换和平移、重复提交及保存失败 | 不变帧保留颜色与透明度，保留循环。非法位移整批拒绝。重绘先确认，复用预览保存不会重复绘制。保存后旧稿可恢复，过期底图不能套用旧 GIF | [帧位移](../tests/frame-shift.test.mjs)、[单帧重绘](../tests/frame-redraw.test.mjs)、[配准](../tests/frame-registration.test.mjs)、[持续编辑](../tests/workspace-continuity.test.mjs) |
| MF-14 | 用闪帧、接缝、局部消失和正常眨眼样例质检。模拟无依据评分、越界帧，再生成、局部采用、忽略或放弃候选 | 区分正常运动与异常，定位原帧。无效批次不产生可信评分。自动返工只处理符合条件的本轮问题。采用前导出原稿，局部采用保留框外内容，旧候选不能覆盖新稿 | [连续性](../tests/gif-continuity.test.mjs)、[局部变化](../tests/gif-continuity-regions.test.mjs)、[视觉报告](../tests/visual-review.test.mjs)、[返工](../tests/suite-repairs.test.mjs)、[选区](../tests/frame-region.test.mjs) |

### 交付与数据恢复

| 编号 | 前置与操作 | 通过条件 | 现有依据 |
| --- | --- | --- | --- |
| MF-15 | 同一插画设置整套和单张字幕。比较单张、ZIP 与压缩预览，切换缺失字体，另一个窗口修改素材后沿用旧版本 | 下载和预览采用同一版本与排版，GIF 时长保留，缺字库有回退。旧版本交付返回 412，须重新载入并预检 | [字幕与下载](../tests/caption-export.test.mjs)、[Windows 字体](../tests/windows-fonts.test.mjs)、[跨页导出](../tests/browser/export-case.mjs) |
| MF-16 | 通用专辑切换到微信模式，分别选择静态和动态目标。模拟缺物料、含义词重复、GIF 超限和旧来源，改名后恢复历史物料 | 通用图不能自动变更用途。区分必需缺项与警告，预览压缩后再预检，不改原文件。改名不使合格微信物料整批失效。来源、背景或定妆不匹配时不得盲目恢复 | [微信模式](../tests/wechat-mode.test.mjs)、[物料历史](../tests/material-versions.test.mjs)、[交付完整性](../tests/delivery-integrity.test.mjs) |
| MF-17 | 读取旧签名物料、压平字幕及未标注来源的工程。重启、改介绍、切换历史版本后再导出 | 可验证的旧签名迁移后仍可用。旧图保留原像素，确认无字仅作用于指定版本。主题缺乏依据时要求核对 | [旧版交付](../tests/legacy-delivery.test.mjs)、[物料历史](../tests/material-versions.test.mjs) |
| MF-18 | 对同一作品分别导出选集、整套素材和工程，导入空实例。用夹具提供截断素材或不一致清单 | 对照下表检查清单和文件，导入得到独立 ID。工程可恢复历史与草稿，不带连接配置。缺失或损坏时不得报告成功或替换原作 | [素材导入](../tests/project-import.test.mjs)、[持续编辑](../tests/workspace-continuity.test.mjs)、[交付完整性](../tests/delivery-integrity.test.mjs) |
| MF-19 | 让两个隔离实例同步同一回环 WebDAV 目录。模拟不支持条件写、断网、等长损坏、并发冲突和远端删除 | 缺强条件写保护时拒绝。损坏对象须修复或停止发布。清单读回成功后才推进目录。普通同步不直接移除本机原件，保留两份重试不丢草稿或本地系列关联 | [同步回归](../tests/webdav-sync.test.mjs)、[同步实现](../server/project-sync.mjs) |

**MF-18 文件核对表**

| 操作 | 检查 ZIP 内部 | 不应误判 |
| --- | --- | --- |
| 下载已选 | `manifest.json` 的 `schemaVersion=3`，核对 `files`、所选编号和对应主图、缩略图 | 未选内容、分镜和提示词不随选集交付。回导可补空位 |
| 整套或允许缺项的通用包、微信投稿包 | `manifest.json` 的 `schemaVersion=2`，对照 `expectedCount`、`exportedCount`、`partial`、`omittedGifs` 和实际文件 | 允许缺项仅适用于通用包。微信包不能用 `partial` 或 `ids` 绕过预检。非选集包可含完整清单和创作提示词 |
| 完整工程 | `meme-forge-project.json` 的 `version=1`，对照素材清单的文件名、大小、摘要和可解码性 | 工程含对话、草稿与工作历史。单套工程不能替代整个数据目录的停服备份 |

清单规则见 [导出](../server/export.mjs)、[素材包导入](../server/project-import.mjs) 和 [工程读写](../server/project-backup.mjs)。

### 浏览器工作流

| 编号 | 最小复现集合 | 核对点 |
| --- | --- | --- |
| MF-20 | [工作区用例](../tests/browser/workspace-cases.mjs) 中的 `library-refresh-order`、`import-step`、`chat-cross-failure`、`reconnect-shrink`、`draft-exit`、`draft-backup`、`draft-during-chat` | 乱序刷新不覆盖新选择。重连后清单缩短时选中项仍有效。跨作品的聊天失败不会写错窗口，离开编辑器或立即备份时不丢输入 |
| MF-21 | [界面用例](../tests/browser/interface-cases.mjs) 中的 `mobile`、`ime`、`settings-merge`、`settings-profile-reload`、`estimate-stale`、`suite-estimate-stale`、`design-conflict` | 390×844 下无横向溢出，抽屉正反向 Tab 循环，Escape 后焦点返回触发器。中文组合输入不误发。跨窗口更新后保留编辑内容并要求重新核对 |

修改对应组件时也跑 [用例注册表](../tests/browser/workspace.mjs) 中的专项回归。

- MF-10、MF-14 对应 `suite-review`、`suite-repairs`、`direct-repair`、`identity-scores`。核对问题定位、评分、比较与采用结果。
- MF-13 对应 `gif-timing`、`gif-position`。核对预览、保存和重开后的帧状态。
- MF-15、MF-16 对应 `caption-merge`、`export-revision`、`single-download-revision`、`material-versions`。核对单张和批量下载都能识别过期预览。

**MF-05 与 MF-20 建议补验草稿删除路径**。在隔离实例中为测试副本模拟草稿保存失败，确认浏览器仍暂存输入。用界面移入回收站并恢复，核对输入。再次制造未确认草稿，只对该副本执行永久删除，再核对对应暂存及其他作品是否受影响。[草稿队列](../src/plan-draft-queue.js) 使用 `localStorage`，[永久删除界面](../src/App.tsx) 清理同名键时使用 `sessionStorage`。现有代码不足以保证未确认的本地草稿也被清除。不要清空整个浏览器存储来使测试通过。

### 部署与发行

| 编号 | 前置与操作 | 通过条件 | 证据范围 |
| --- | --- | --- | --- |
| MF-22 | 分别验证回环、内置登录、可信反代与来源校验。覆盖网页、素材、API、健康检查、错误凭据和冷却 | 默认仅回环可用，未认证请求受保护，非法来源拒绝，可信代理下按正确客户端处理失败次数。重启和端口冲突不损坏数据 | [部署测试](../tests/deployment.test.mjs)、[进程测试](../tests/service-lifecycle.test.mjs)、[平台部署脚本](../deploy/check-deployment.mjs) |
| MF-23 | **建议补验**。反代认证同时启用共享密钥，分别检查模板传值、缺失或错误请求头、合法请求及容器本机健康探针 | 只有符合信任条件的站点请求能访问受保护资源，错误或缺失密钥返回 403，健康检查能持续通过。日志和报告中不输出密钥 | 当前组合存在下述缺口。现有反代用例未配置共享密钥，发行流程的容器重建使用内置登录 |
| MF-24 | 手动运行发行工作流，核对版本、源码验证和两个平台的试装结果。模拟上传、提升镜像或公开草稿中断 | 手动运行只产生验证产物。正式发布前附件齐全且摘要匹配，重复运行不会改写已公开版本 | [发行工作流](../.github/workflows/release.yml)、[发布重试测试](../tests/release-publish.test.mjs)、[发布脚本](../deploy/publish-release.mjs) |
| MF-25 | **建议补验**。用上一发行版建立代表性工作区，停服备份。在副本上升级、重启，再从升级前备份演练回退 | 新版能打开旧作品，角色、草稿、已完成素材和历史可用，无自动重发。旧版使用升级前的数据副本后仍可预检、导出与回导 | [旧版数据测试](../tests/legacy-delivery.test.mjs) 和 [部署检查](../deploy/check-deployment.mjs) 只覆盖部分路径。同版覆盖安装与重建容器不能证明跨版本升级成功 |

**MF-23 当前阻塞点**

1. [Compose 模板](../compose.yaml) 的服务环境未映射 `MEME_FORGE_PROXY_SECRET`。[发布脚本](../deploy/publish-release.mjs) 仅替换镜像行。仅在 Compose 旁写入环境变量，服务进程仍可能取不到密钥。按 [部署校验](../server/deployment.mjs) 的实现，空密钥不会执行该项拒绝。
2. 服务确实收到非空密钥且启用反代认证后，[服务入口](../server/index.mjs) 在可信请求检查后仍校验 `X-Meme-Forge-Proxy-Secret`。[容器探针](../server/healthcheck.mjs) 只处理内置登录，不发送这个头。按当前代码推断，回环健康检查也会收到 403。
3. 在模板传值和探针都通过组合验证前，暂停依赖该模式的部署。已有受信回环或经验证的内置登录部署可继续使用原配置。不要以放开监听范围、关闭来源校验或跳过健康检查来消除报错。

## 发布与升级

### 发行前检查

1. 先检查 [更新日志](../CHANGELOG.md) 的「未发布」段，区分当前源码与已发布标签。正式发行时同步 [package.json](../package.json)、[锁文件](../package-lock.json) 顶层及根包版本，并为新标签准备唯一的 `## vX.Y.Z` 非空说明。不要复用历史标签。
2. 在普通开发终端执行 `node deploy/release-metadata.mjs` 可检查版本和说明。未传文件参数且未设置 `GITHUB_OUTPUT` 时只读。仅在标签上下文中才把标签名与包版本比较，见 [元数据脚本](../deploy/release-metadata.mjs)。脚本通过不代表未发布功能已经交付。
3. 在 GitHub Actions 选择目标提交对应的分支，手动运行「Meme Forge 发行版」。`version` 通过后调用 CI，`windows` 与 `linux` 依赖上述检查。仅推送匹配版本标签才进入 `publish`。不在本机构建安装包或镜像。
4. 对照下表收集平台结果。涉及旧数据、备份、模型配置或存储迁移时，在候选版本上补做 MF-25。核对 [许可证](../LICENSE)、[组件声明](../THIRD_PARTY_NOTICES.md) 与同标签源码。

| 平台 | 工作流实际检查 | 保留的验证信息 |
| --- | --- | --- |
| Windows x64 | [启动器](../deploy/windows/Launcher.cs) 与 [安装脚本](../deploy/windows/MemeForge.iss) 由工作流构建。试装后模拟端口占用，核对新端口、退出、同版覆盖安装及再次启动 | 对应提交、版本、`meme-forge-windows-x64` 产物和部署检查步骤结果 |
| Linux amd64 | 使用 [Dockerfile](../Dockerfile) 构建。检查文件与运行环境记录，空卷启动，创建作品，再带内置登录重建容器，核对同一作品 ID | 对应提交、版本、`meme-forge-linux-amd64` 产物和容器重建结果 |

两个平台复用 [部署验收脚本](../deploy/check-deployment.mjs)，包括健康版本、字体、空库创建、纯文字 PNG 和 GIF、本地质检、草稿、ZIP 回导及重启后再读。该脚本会创建和导入作品，不能对日常实例做只读探测。

正式发布从候选镜像解析摘要，以摘要固定发行版 `compose.yaml`。仓库根模板要求提供 `MEME_FORGE_IMAGE`，不能直接替代发行附件。应有 Windows 安装包、固定摘要的 Compose 文件、同标签源码 ZIP 和 `SHA256SUMS.txt`。校验清单列出前三个文件。工作流中的 Linux 镜像归档用于验证和发布，不属于这四个公开附件。

### 升级与回退演练

1. **记录基线**。使用合成作品覆盖纯文字、角色系列、静态与动图历史、已确认草稿、候选、回收站和本地字体。记录旧版本、成品数量、关键素材 ID 与摘要、最近任务状态、Compose 项目和卷标识。准备上一个已验证版本的安装介质或固定镜像摘要。
2. **停服备份**。等待写入完成，确认草稿已写入作品。退出托盘程序或停止容器，备份完整数据目录、原部署配置和单套工程。Windows 默认目录为 `%LOCALAPPDATA%\Meme Forge\data`，容器内为 `/data`，源码取 `DATA_DIR` 或 `.data/`。备份含凭据，须限制访问。升级和回退各用独立副本，避免两个实例同时打开同一目录。
3. **升级副本**。Windows 使用经过核验的发行安装包覆盖安装。Compose 保持项目与卷映射，替换成目标发行附件，依次执行 `docker compose pull`、`docker compose up -d --wait`、`docker compose ps`。具体操作见 [数据目录与升级](../README.md#数据目录与升级)。不要移除卷。
4. **验证新版本**。确认健康响应版本、网页与认证，检查作品 ID、草稿和成品数量。复跑 MF-01、MF-05、MF-09、MF-17、MF-18，重启再检查。对已迁移签名与时间字段按业务结果比较，避免把合法迁移当作文件损坏。验收前保持真实同步断开。
5. **触发回退**。发现不可读、漏稿、重复模型调用、交付不一致或访问保护失效时，停止新实例并保留故障副本和新增作品。恢复上一版程序或原固定摘要，配合升级前备份启动。不要让旧程序直接写入新版迁移后的唯一工作区。再核对原作品、版本、预检与回导，确认无异常后才恢复正常使用和同步。

### 放行判断与失败记录

- **工作流硬性条件**。版本、锁文件、更新日志、CI 或任一平台验证失败时，发行工作流不会继续正常发布。附件与镜像摘要不符时停止。草稿阶段可在确认失败原因后重跑同一标签的工作流。已公开版本仅复核原附件，需要变更时另发修复版本。
- **建议的人工阻塞条件**。有草稿丢失、旧版本覆盖新稿、未经确认的模型调用、密钥泄露、备份不可回导或回退失败时暂停放行。MF-23 单独限制依赖该部署方式的场景。未实测的真实模型兼容性、生成质量及微信审核结果不能从本地回归推断。
- **复现记录**。附提交、平台、Node 与浏览器版本、用例编号、最小命令、输入类型、预期和实际状态、调用次数、重启前后差异及回退结果。失败时保留脱敏错误和相关工作流步骤，区分未执行、环境阻塞与断言失败。排障入口见 [文件与故障恢复](DEVELOPMENT.md#工作区文件与故障恢复)。
