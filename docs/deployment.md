# 容器部署

一个容器包含 LIM Web、`lim-server` 和 Caddy。浏览器访问同一个端口即可加载页面、调用 API 和连接 WebSocket。默认使用容器内的 SQLite，数据和配置放在 `/data`。

## 直接运行

GHCR 镜像发布后，下载仓库根目录的 [compose.yaml](../compose.yaml)，在文件所在目录启动。

```sh
docker compose up -d
```

打开 [localhost:8080](http://localhost:8080/)。也可以用 Docker 直接启动镜像。

```sh
docker run -d --name lim --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v lim-data:/data \
  ghcr.io/laull9/lim:main
```

发布工作流会为 `main` 推送更新后的 `:main` 镜像。版本标签 `vX.Y.Z` 会发布 `:vX.Y.Z` 和 `:X.Y.Z`，稳定版同时更新 `:latest`。镜像支持 Linux amd64 和 arm64。Compose 用 `LIM_IMAGE_TAG` 选择标签。GHCR 首次发布时包默认私有，仓库维护者将包设为 Public 后，用户即可匿名拉取。

## 公网 HTTPS

在服务器上用 Compose 启动 LIM，把浏览器访问的 HTTPS 地址设置为 `LIM_PUBLIC_ORIGIN`。这个值决定通行密钥的站点身份。

```sh
LIM_PUBLIC_ORIGIN=https://chat.example.com docker compose up -d
```

在主机的 HTTPS 反向代理上，把此域名的请求全部转发到 `127.0.0.1:8080`。例如主机使用 Caddy 时可以配置如下。

```caddyfile
chat.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

默认仅在主机回环地址发布容器端口。已有代理须支持 WebSocket Upgrade。需要更换主机端口时设置 `LIM_PORT`，同时把代理上游改成对应端口。本地通行密钥使用 `localhost` 地址。[通行密钥协议配置](rpc.md#通行密钥)

## 持久化与升级

- 首次启动在 `/data` 生成 `lim.json`、`operator.token` 和 `lim.db`。操作员令牌仅写入权限为 `0600` 的文件。配置中的恢复代次和数据库须一同保留。
- 已有数据卷以 `/data/lim.json` 为准。`LIM_PUBLIC_ORIGIN` 用于生成初始配置。后续修改域名时，更新配置中的 `passkey_origin` 并重启。启用 GitHub OAuth 时同步更新 `github.public_origin` 和 GitHub 回调地址。通行密钥与原域名绑定。
- 容器以 UID/GID `10001:10001` 运行。使用 Docker 命名卷可以直接启动。绑定宿主目录时，为此 UID/GID 授予写入权限。同一个数据目录供一个 LIM 容器使用。
- 升级前备份数据卷，再运行 `docker compose pull` 和 `docker compose up -d`。需要重新创建容器时继续挂载原数据卷。`docker compose down -v` 会删除 Compose 管理的命名卷。[备份与恢复](recovery.md)

`GET /health/ready` 通过容器入口检查代理和后端数据库。部署后可用 `docker compose ps` 查看健康状态。已有 PostgreSQL 时，可在 `/data/lim.json` 选择 `postgresql` 后端，再为容器提供 `LIM_SERVER_PG`。[独立服务配置](rpc.md#启动)

## 从源码构建

```sh
git submodule update --init --recursive
docker build -t lim:local .
python3 -B tests/integration/run_container.py lim:local
```

将上面的 `docker run` 命令中的镜像改为 `lim:local` 即可使用本机构建。GitHub Actions 在 amd64 和 arm64 原生运行器上分别构建和测试，并在主分支或版本标签通过后发布多架构清单。[容器工作流](../.github/workflows/container.yml)
