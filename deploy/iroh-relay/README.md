# 自建 Shadow relay

适用 Linux amd64 / arm64、Docker Engine（BuildKit）与 Docker Compose v2+，以下命令从本目录执行，示例使用原生 Linux rootful Docker。Auth 从仓库根构建，`Dockerfile.dockerignore` 仅允许 `src/network/relay-auth/` 下的三个运行时源文件。使用 Node 24（至少 24.15）的原生 TS 和 SQLite，不安装 npm 依赖。Relay 从 [iroh v1.7.0](https://github.com/n0-computer/iroh/releases/tag/v1.7.0) 获取对应架构的 Linux musl 资产，BuildKit 用 `relay.Dockerfile` 中固定的 SHA-256 校验。升级须重新核对摘要和[配置、回调协议](https://github.com/n0-computer/iroh/blob/v1.7.0/iroh-relay/src/main.rs)。

## 网络和证书

- 用专用域名（下例 `relay.example.org`）直接解析到服务器。保证发布的所有 A/AAAA 地址都可达；不要用只转发 HTTP 的 CDN。放行并按需转发 TCP 443（HTTPS relay，容器内 4443）、UDP 7842（QUIC 地址发现，QAD）、TCP 8443（Auth HTTPS）。Docker 发布端口可能绕过宿主机防火墙规则，另检查上游安全组。
- 事先为该域名签发 Node 和原生 Iroh 都信任的 TLS 证书（优先使用公共可信 CA，例如用 DNS-01 验证域名），准备含中间证书的 PEM 链和匹配的未加密 PEM 私钥。两个服务共用该域名和证书，不自动签发或续期。仅配置 `NODE_EXTRA_CA_CERTS` 或 `SSL_CERT_FILE` 不代表原生绑定信任私有 CA：隔离环境中出现过 Node 校验通过、原生客户端报 `UnknownCA`、未到达回调的情况。不要关闭 TLS 校验。用 [Shadow 的原生探针](../../docs/iroh.md#optional-self-hosted-relay) 验证。
- Relay 要求 `iroh-relay-v3`；客户端地址必须与签名绑定的公网 URL `https://relay.example.org/` 一致，不使用容器端口。Auth 基址是 `https://relay.example.org:8443/`。metrics 已关闭，HTTP 探测仅在容器回环上监听。
- Relay 仅在 Compose 网络内向 `http://auth:8787/internal/check` 发送带独立 Bearer 和 `X-Iroh-Endpoint-Id` 的 POST。8787 不发布；不要把不受信任的容器接入该网络，也不要把此路径代理到外部。只有 HTTP 200 且正文恰为 `true` 才放行。Auth 尚未就绪或失联时，新接入会失败，待恢复后重试。

## 同机 IPv6 部署（保留 443）

以下为独立于默认 Compose 的原生部署约束，不要将默认的 `443:4443` 映射直接用于已有 443 服务的主机。

- 使用公信证书和仅有 AAAA 的域名时，先核实 Main、手机所在的外网及确需中继的 Child 都有可用 IPv6 路由。无 IPv6 的设备仍可在 IPv4 局域网中直连，但不能指望纯 IPv6 中继提供公网回退。先更新 Main、桌面 Child 和 Android（Build 10 或更新）。
- 原生 Relay 使用 `https_bind_addr = "[::]:9443"`、`quic_bind_addr = "[::]:7842"`、`relay_urls = ["https://relay.example.org:9443/"]`，在 Main 中填写 `https://relay.example.org:9443`。数据入口端口属于握手身份，不能仅做端口转发而在地址中省略。防火墙只允许所需的 IPv6 TCP 9443、8443 和 UDP 7842；不替换其他服务的 443 规则。
- 同机 Auth 设置 `SHADOW_RELAY_BIND=::`，仅管理入口监听 IPv6 8443，回调固定在 `127.0.0.1:8787`。Relay 的 `[access.http]` 使用 `url = "http://127.0.0.1:8787/internal/check"`，另设专用回调令牌，切勿暴露 8787。`::1` 供本机隔离测试。Compose 中的 `0.0.0.0` 为容器内部通信保留，不应用于同机原生部署。
- 低内存主机先设置独立服务和内存上限，验证证书续期和服务重载方案。仅在真实身份准入与中继回传验证通过后切换，切换时让设备保持局域网可达。旧的中继入口不会和新的入口同时启用。

## 首次启动

以下在受信主机的 root shell 中执行。把路径、域名换成实际值；`RELAY_HOME` 必须是仓库外**新建**的专用绝对路径。后续管理命令都需保留或重新导出这两个变量。

```sh
export RELAY_HOME=/srv/shadow-iroh
export RELAY_DOMAIN=relay.example.org
(
  set -euC
  umask 077
  mkdir -m 700 "$RELAY_HOME"
  install -d -o 10001 -g 10001 -m 700 "$RELAY_HOME/data"
  install -o 10001 -g 10001 -m 400 /path/to/fullchain.pem "$RELAY_HOME/fullchain.pem"
  install -o 10001 -g 10001 -m 400 /path/to/privkey.pem "$RELAY_HOME/privkey.pem"
  for name in admin callback; do
    raw=$(openssl rand -base64 32)
    printf '%s' "$raw" | tr '/+' '_-' | tr -d '=' > "$RELAY_HOME/$name"
    test "$(wc -c < "$RELAY_HOME/$name")" -eq 43
    chown 10001:10001 "$RELAY_HOME/$name"
    chmod 400 "$RELAY_HOME/$name"
  done
)
```

确认初始化成功后再继续。Compose 的本地文件 secrets 是只读挂载，不提供静态加密。示例用容器 UID/GID 10001；若使用用户命名空间映射，按映射调整文件所有者。`admin` 仅供受信任管理端和 Auth 使用，安全传给管理端；`callback` 仅供两个容器使用，启动脚本从文件读入 relay 进程的 `IROH_RELAY_HTTP_BEARER_TOKEN`。不要混用、提交或输出密钥，勿开启 shell 跟踪、relay debug 日志或转储进程环境。

```sh
docker compose config --quiet
docker compose build --pull
docker compose up -d
docker compose ps
```

可从外部运行下列只读探测，核对两个 TCP 入口的证书链和域名。第一条应验证成功，第二条应输出 `404`（公网 Auth 没有此内部路由）。它们不验证 QAD 或 relay 握手。

```sh
openssl s_client -brief -verify_return_error -verify_hostname "$RELAY_DOMAIN" \
  -connect "$RELAY_DOMAIN:443" -servername "$RELAY_DOMAIN" </dev/null
curl -sS -o /dev/null -w '%{http_code}\n' "https://$RELAY_DOMAIN:8443/internal/check"
```

管理端保存配置前可向 `https://relay.example.org:8443/v1/check` 发送 `POST`，带 `Authorization: Bearer <admin>` 和 `Content-Type: application/json`，正文为 `{}`。仅 HTTP 200 且响应为 `{"ok":true}` 表示 Auth 接受管理凭据。该接口不修改允许列表、版本或票据，也不验证数据库可写、内部回调或 relay 握手。旧版 Auth 可能返回 404，需先更新 Auth。

用实际客户端走完授权并测试连接。新库无授权；管理端同步允许列表或设备兑换有效票据后才能接入。**回调仅在建立 relay 连接时检查**，撤销不保证断开已有连接；必要时重启 relay（影响所有 relay 客户端）。这也不终止已建立的点对点直连，不替代应用层鉴权，且不限制 QAD。

## 维护

- 停服用 `docker compose down`。停止两个服务后再备份整个 `$RELAY_HOME/data`（含 SQLite 可能存在的 WAL、SHM），保留权限和属主。密钥和 TLS 材料另行加密保管。恢复时先停服，恢复完整目录和权限，核对授权状态，避免旧快照重新启用已撤销的权限或票据；再 `docker compose up -d`。
- 续证后替换链和私钥并保持权限；轮换密钥时仍需分别生成独立的 32 字节随机数、编码为无填充 base64url。管理员密钥变更需同步管理端。文件替换后运行 `docker compose up -d --force-recreate` 重新挂载并加载，安排维护窗口以应对短暂中断。
