# Codex Remote Tunnel

远程 Codex 连接的隧道、代理桥接与健康检查脚本。

仓库只维护通用源码、配置模板和测试。真实地址、端口、用户名、证书路径、项目路径与登录信息由各机器的 SSH 配置或环境变量提供，不应写入源码、提交说明、标签或测试数据。

## 目录

| 目录 | 内容 |
| --- | --- |
| `local/` | 本机隧道、保活、健康检查及测试 |
| `remote/` | Codex wrapper、功能探针、任务检查及测试 |
| `remote/http-bridge/` | HTTP 到 SOCKS 桥接及依赖锁文件 |
| `launchd/` | 使用占位符的 LaunchAgent 模板 |
| `config/` | 不含实际部署值的配置示例 |
| `tools/` | 配置渲染与隐私检查 |

## 配置

参照 `config/ssh-tunnel.conf.example` 在仓库外配置两个 SSH 别名：一个用于普通控制命令，一个仅用于反向隧道。主机、用户和 SSH 端口只写进个人 SSH 配置。

可配置环境变量见 `config/environment.env.example`。回环代理的示例默认端口为 SOCKS `1080` 与 HTTP `8080`；自定义时，SSH 转发、桥接、wrapper 和检查器必须使用一致的值。远端变量须在远端设置，SSH 不会自动传递本机变量。

生成本机 LaunchAgent 文件：

```sh
python3 tools/render-launchd.py
```

输出在被 Git 忽略的 `generated/launchd/`。该命令不安装或启动服务。

## 多端保活

同一远端端口只能有一个监听者。发现已有监听时，本机隧道进入待机，不终止远端 SSHD；端口释放后再自动接管。HTTP 桥接采用相同的待机机制。

本机通过锁防止重复管理，并以私有的 `tunnel-owner.json` 记录当前子进程。健康检查只允许在确认任务空闲后重启本机拥有的隧道；外部或未知归属的异常监听需要其所属控制端处理。SSH 快速失败会逐步退避，避免反复抢占。

需要隔离多台电脑时，为每台电脑配置不同的远端 SOCKS 端口。参照 `config/gateway.json.example` 在远端仓库外创建私有的 `~/.codex/remote-tunnel/gateway.json`，应用仍使用其中的固定 HTTP 入口。

只有指定电脑设置 `CODEX_GATEWAY_MODE=owner`。其他旧桥接调用在检测到该配置后仅维持待机，不再绑定入口。`allowFallback=false` 时只探测、使用指定主上游，主上游不可用就返回 503，不改用另一台电脑或直连。只有显式允许备用路由时，后续新连接才会选择健康备用；不会重放业务请求或迁移已建立的连接。配置中的 CA 文件用于严格验证 HTTPS 健康探针。

## 验证

使用 macOS、Bash、Python 3、Node.js 24 和 npm：

```sh
make deps
make test
make privacy
```

测试使用模拟客户端、临时目录和本机随机回环端口，不连接实际服务器、不调用真实模型、不重启服务。隐私检查针对待提交内容，不能替代人工审查。

修改源码、提交版本和部署是三个独立步骤。部署前应在仓库外备份目标文件，并确认没有运行中的任务。详细约定见 [维护说明](docs/maintenance.md)。
