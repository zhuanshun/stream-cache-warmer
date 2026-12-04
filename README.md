# Stream Cache Warmer

流媒体 CDN 预热工具，带中文网页工作台。批量导入点播 M3U8，完整下载清单、各码率、音轨、字幕、初始化文件及分片；下载成功后立即清理文件，保留下载记录。**成功任务不会自动重复下载，只有手动选择“重新下载”才会重下。**

支持成千上万条任务的分组、跨页选择、整组换域名与移除。Linux + Docker 一条命令安装，无需单独部署前端或数据库。

## 一条命令安装

服务器需要 Linux、Docker Engine、Docker Compose v2（支持 `--wait`）、curl 和 tar。当前用户应能运行 `docker info`。

```sh
curl -fsSL https://raw.githubusercontent.com/zhuanshun/stream-cache-warmer/main/install.sh | bash
```

安装到 `~/stream-cache-warmer`，构建镜像并等待服务健康后，终端会显示随机生成的管理密码。打开 **`http://服务器IP:8787`** 登录；如无法访问，请检查服务器防火墙或安全组是否允许该端口。

密码保存在安装目录的 `.env`。修改其中的 `WARMER_UI_PASSWORD`（至少 12 位）、`WARMER_UI_PORT` 或 `WARMER_UI_BIND` 后，执行 `docker compose up -d` 应用。公网长期使用可通过自己的反向代理配置 HTTPS。

默认空队列也能启动，进入网页后直接上传 TXT 或粘贴 URL，无需先在服务器编辑地址文件。

## 网页操作

| 需求 | 操作位置 |
| --- | --- |
| 导入几千个 URL | 右上角 **批量导入**，拖入 UTF-8 TXT 或粘贴，每行一个地址；每批最大 10 MiB、100000 行，超限明确提示，不截断输入 |
| 按来源、日期或批次整理 | 导入时选择已有分组或新建分组；左侧 **任务分组** 可搜索、切换和管理 |
| 整理已导入的任务 | 勾选任务 → **移入分组**，可直接新建目标分组 |
| 选择整个分组 | 切换分组，勾选表头复选框，再点 **选择当前筛选的全部 N 项** |
| 跨页批量操作 | 换页保留选择；切换分组、搜索或状态筛选时清空选择，避免误操作 |
| 一次显示更多任务 | 列表底部选择 **20 / 50 / 100 / 200 条 / 页**，支持首页、末页和输入页码跳转 |
| 修改已有任务的域名 | 勾选任务 → **换域名**，或右上角 **批量换域名** |
| 导入前修改域名 | 导入弹窗勾选 **导入时更换域名**，填旧域名、新域名，然后导入 |
| 删除分组或整组任务 | 分组右侧 **⋯** 或 **管理分组** → **删除分组**；可仅删分组，或同时移除组内任务 |
| 显式重新预热 | 勾选任务 → **重新下载**，确认后请求所选任务及分片 |
| 修改限速与磁盘保护 | 左侧 **下载与清理设置**，保存后立即生效 |
| 暂停、查看错误或导出 | 顶部 **暂停队列**、左侧 **运行日志**、列表右上 **导出 URL** |

列表区域独立滚动，分页操作固定在列表底部；任务状态、下载进度、速度和磁盘信息自动刷新。分组、任务、设置和暂停状态保存在数据卷，重启后恢复。

旧域名可填 `old.example.com`、`IP:端口` 或完整来源 `https://old.example.com`；新域名建议填 `https://new.example.com`。转换保留路径和查询参数，不添加随机参数。默认同时替换清单内匹配旧域名的绝对分片、子清单与密钥 URL。需要确认新 CDN 接受原有签名；目标地址冲突或规则循环时，整次修改会被拒绝，原任务不变。

移除任务只从列表移除，**成功记录仍保留**。再次导入同一地址不会自动重下，需要时使用“重新下载”。更换域名生成的新 URL 按新地址的下载记录判断是否需要下载。

## 限速与自动清理

默认总限速 **5 MiB/s**，同时预热 **4 个视频任务**，全部任务共享 **4 个并发请求**。在网页「下载与清理设置」分别设置 **同时预热任务数** 与 **总并发请求数**，例如 `4 / 8` 表示同时处理 4 个视频，所有清单与分片合计最多 8 个请求。请求槽位按活动任务分配，任务完成后会把容量让给剩余任务；顶部会显示实际活动任务数和请求占用。

全部任务共用总下载限速；设为 `0` 表示不限速。限速通过流式读取背压控制，网络缓冲允许短暂突发。旧配置未填写 `taskConcurrency` 时自动使用 4，原有 `concurrency` 作为全局请求上限继续生效；成功任务和已下载分片的记录保持不变。

默认开启 **下载完成后立即清理文件**：完整落盘并保存成功记录后删除，不积累视频文件。关闭即时清理后，按最旧文件顺序清理本程序缓存，默认规则为：

- 磁盘占用达到 85% 时，尽量降到 75%。
- 至少保留 5 GiB 可用空间。
- 本地缓存上限 20 GiB，超过时尽量清至限额的 80%。

程序运行和空闲时都会检查空间。无法通过清理本程序文件释放足够空间时，暂停下载并定期重试，空间恢复后继续。只清理自身管理的文件，不递归删除其他目录；去重记录不随视频文件清理。

## Docker 日常管理

```sh
cd ~/stream-cache-warmer
docker compose ps
docker compose logs -f --tail=100
docker compose restart warmer
```

停止服务用 `docker compose stop`，恢复用 `docker compose up -d`。**不要执行 `docker compose down -v`**，这会删除历史数据卷和其中的分组、任务、设置及去重记录。

安装脚本重复运行会保留已有程序、配置、密码和进度，不自动覆盖代码。更新时停止服务并备份，将新源代码替换到安装目录，保留 `.env`、`config.json`、`urls.txt`，再执行 `docker compose up -d --build`；命名数据卷继续使用原卷。

自定安装目录或初始限速，可先下载脚本再执行：

```sh
curl -fsSL https://raw.githubusercontent.com/zhuanshun/stream-cache-warmer/main/install.sh -o /tmp/stream-cache-warmer-install.sh
HLS_WARMER_DIR=/opt/stream-cache-warmer HLS_WARMER_SPEED_MIB=10 bash /tmp/stream-cache-warmer-install.sh
```

`bash install.sh --no-start` 只准备配置、不启动容器。可选环境变量 `HLS_WARMER_URLS` 接受换行分隔的初始 URL，正常使用直接在网页导入即可。

## 数据保存与迁移

Docker 使用命名卷 `warmer-data`（实际名称带 Compose 项目前缀）。重要文件包括：

```text
downloads/
  .m3u8-warmer      程序目录标识
  .instance.sqlite 操作系统文件锁，异常退出后自动释放
  manager.json     网页任务、分组、设置和重新下载意图
  history.log      成功任务、资源及重新下载代次的去重记录
  redownload.json  命令行显式重新下载队列
  cooldowns.json   远端限流的下次可重试时间
  jobs/            未完成任务的资源清单
  partials/        进行中的临时文件
  objects/         完整文件，默认成功后立即删除
  status.json      最后一轮统计
```

备份前停止服务，备份配置、`.env` 和整个数据卷。恢复时使用相同配置与完整数据目录。进度文件含实际 URL 和签名参数，不要提交到公开仓库。

已有 Node 版本下载历史时，安装脚本会拒绝启动新的 Docker 数据卷，以免重复下载。可继续使用原数据目录启动 Node 网页模式。迁移到 Docker 时，先停止旧进程、备份 `downloads`，再增加覆盖文件将原目录挂载进去：

```yaml
# compose.node-data.yaml
services:
  warmer:
    volumes:
      - ./downloads:/app/downloads
```

容器以非 root 的 `node` 用户运行。确认备份和目录路径后，用 `sudo chown -R 1000:1000 ./downloads` 将**这个下载目录**的读写权限交给容器 UID 1000，然后启动：

```sh
docker compose -f compose.yaml -f compose.node-data.yaml up -d --build --wait
```

后续管理和重建也要带上同样的 `-f` 参数，确保一直使用原数据目录。不要同时运行两个实例使用同一目录。

## 直接使用 Node.js

需要 **Node.js 24.15+**，无第三方运行依赖，支持 Linux 与 Windows；Docker 镜像自带运行环境。

```sh
cp config.example.json config.json
cp urls.example.txt urls.txt
export WARMER_UI_PASSWORD='换成至少12位的管理密码'
node src/cli.mjs --ui
```

默认监听 `127.0.0.1:8787`，远程访问时设置 `WARMER_UI_HOST=0.0.0.0`。PowerShell 对应命令：

```powershell
Copy-Item config.example.json config.json
Copy-Item urls.example.txt urls.txt
$env:WARMER_UI_PASSWORD = '换成至少12位的管理密码'
node src/cli.mjs --ui
```

`urls.txt` 可作初始任务来源，每行一个 HTTP(S) M3U8 URL，空行和 `#` 注释忽略。网页新任务保存在 `manager.json`，不会改写该文件。网页设置优先于对应的配置文件选项；高级请求头和访问限制在 `config.json` 中配置。

### 纯命令行批量操作

| 操作 | 命令 |
| --- | --- |
| 检查配置和 URL，不下载、不写进度 | `node src/cli.mjs --check` |
| 持续扫描新增和未完成任务 | `node src/cli.mjs` |
| 只处理一轮未完成任务 | `node src/cli.mjs --once` |
| 显式重下当前清单 | `node src/cli.mjs --redownload` |
| 显式重下一份指定清单 | `node src/cli.mjs --url-file selected.txt --redownload` |
| 查看最后一轮统计 | `node src/cli.mjs --status` |
| 输出每个文件日志 | `node src/cli.mjs --verbose` |

命令行模式读取配置和 URL 文件，不读取网页导入的任务列表。操作同一数据目录前先停止网页或后台实例。默认每 30 秒扫描，只处理新增和未完成任务；已成功分片持久去重，失败项可续跑。单轮有失败退出码为 1，正常完成为 0。

## CDN 与 HLS 行为

- 应导入经过 CDN 的 URL；可用域名替换功能将原地址和清单内匹配的绝对 URL 转到目标 CDN。
- 不加随机参数、不加 `Cache-Control: no-cache`、不发条件请求。支持查询签名、相对 URL 和最多 5 次重定向；相对资源基于最终清单地址解析。[HLS 规范](https://www.rfc-editor.org/rfc/rfc8216)
- 主清单默认预热全部码率、音轨、字幕和 I 帧清单。只需某一码率时，导入其媒体清单即可。
- `EXT-X-BYTERANGE` 完整下载底层文件一次，不发 Range 请求。默认单文件上限 1 GiB，可调整 `maxFileBytes` 和缓存上限。
- HTTP(S) 密钥按普通文件下载，不解密、不合并，不获取非 HTTP(S) DRM 许可证。用于点播，不追踪直播新增分片。
- 按完整 URL（含查询参数）去重，不同签名视为不同资源。日志隐藏查询参数，原始 URL 仍保存在私有进度文件。
- 自定义 `headers` 仅发送给入口同源地址和 `credentialHosts` 中明确列出的精确 `host[:port]`。可用 `allowedHosts` 限制允许访问的主机。
- 超时、408/425/429 和 5xx 按退避规则重试，超过 5 秒的冷却持久保存并先处理其他任务；404 等失败留待下一轮重试。
- HIT/MISS/UNKNOWN 来自响应头，只是命中线索。缓存时间、缓存键及地区覆盖由 CDN 规则和路由决定；下载成功不能保证所有地区已缓存，过期后需手动重下。

## 验证

```sh
node --test test/*.test.mjs
```

测试使用本地 HTTP 服务覆盖下载、去重、续跑、分组、分页 API、批量换域名、设置持久化、登录与跨站保护、磁盘清理、并发取消和安装脚本。GitHub Actions 在 Windows、Linux 和非 root Docker 镜像中运行，并用真实安装脚本验证容器健康、登录和网页资源。记录见 [VERIFICATION.md](VERIFICATION.md)。
