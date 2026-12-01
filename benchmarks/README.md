# HTTP 回环基准

用 Release 构建和本机 HTTP/1.1 持久连接测量端到端延迟。每轮启动独立服务和临时 SQLite 文件或 PostgreSQL 集群。计时包含客户端编码、网络往返、服务端处理和客户端解码。SQLite 使用 WAL 和 `synchronous=FULL`。

```sh
xmake f -m release --toolchain=clang -o build/xmake
xmake build lim-server

# macOS arm64 上的 xmake 产物路径
server=build/xmake/macosx/arm64/release/lim-server
python3 -B benchmarks/rpc_http.py "$server" --backend sqlite --binary
python3 -B benchmarks/rpc_http.py "$server" --backend postgresql --binary
```

PostgreSQL 测试复用集成测试的本机工具配置，可通过 `LIM_PG_BINDIR` 指定 `initdb`、`pg_ctl` 和 `psql` 所在目录。输出为 JSON Lines，每行一轮。默认每种后端 3 轮，每轮 180 次 1 KiB 提交、180 次空页补齐和 60 次大页读取。用旧版二进制比较时去掉 `--binary`。可用 `--repeat 1` 交替运行，以降低系统状态变化的影响。

## 本轮结果

macOS arm64、Homebrew Clang 23.1.6、SQLite 3.54.1、PostgreSQL 18.3。改动前后的 Release 服务交替运行，各 5 轮。表中为各轮 P50 和 P99 的中位数，单位为毫秒。

| 路径 | SQLite 改动前 | SQLite 改动后 | PostgreSQL 改动前 | PostgreSQL 改动后 |
| --- | ---: | ---: | ---: | ---: |
| JSON-RPC 提交 1 KiB | 0.187 / 0.270 | 0.185 / 0.273 | 0.293 / 0.393 | 0.283 / 0.346 |
| JSON-RPC 空页补齐 | 0.097 / 0.143 | 0.067 / 0.100 | 0.219 / 0.270 | 0.152 / 0.182 |
| JSON-RPC 大页，按默认上限截断 | 8.516 / 8.801 | 8.115 / 8.393 | 9.719 / 10.123 | 9.757 / 10.692 |

在改动后的同一进程中，取固定上界的 16 条 64 KiB 消息。JSON-RPC 路径解码全部 Base64 正文，二进制路径解析全部事件头及正文边界。

| 后端 | JSON-RPC P50 / P99（ms） | 二进制 HTTP P50 / P99（ms） |
| --- | ---: | ---: |
| SQLite | 7.809 / 8.106 | 0.671 / 0.807 |
| PostgreSQL | 8.898 / 11.188 | 1.668 / 1.829 |

空页 P50 两个后端均下降约 31%。1 KiB 写入在这组负载下基本持平。固定大页改走二进制 HTTP 后，P50 分别缩短至原来的约 1/12 和 1/5。生产连接数、RSS、跨主机网络和 TLS 的测量列在路线图中。

## gRPC-Web 与 gzip

用带 `--grpc_rpc=y` 的 Release 产物跑相同 16 条 64 KiB 的 Host 文本，大页窗口、持久连接、临时数据库和全部正文解码口径保持一致。需要 `protoc` 和 Python `protobuf`。PostgreSQL 需要 `LIM_PG_BINDIR` 指向本机工具目录。

```sh
python3 -B benchmarks/rpc_http.py "$server" --backend sqlite --grpc-web
python3 -B benchmarks/rpc_http.py "$server" --backend postgresql --grpc-web
```

下表为 macOS arm64 回环、Clang 23.1.6、gRPC 1.85.4、Protobuf 36.2 的三轮中位数。每路径每轮 60 页，单位为毫秒。

| 存储 | JSON-RPC P50 / P99 | 二进制 HTTP P50 / P99 | gRPC-Web P50 / P99 | gRPC-Web gzip P50 / P99 |
| --- | ---: | ---: | ---: | ---: |
| SQLite | 3.706 / 3.981 | 0.721 / 0.831 | 0.782 / 0.961 | 2.740 / 2.815 |
| PostgreSQL | 4.781 / 5.040 | 1.864 / 2.062 | 1.915 / 2.081 | 3.902 / 4.024 |

测试正文由重复字符构成。单页 gRPC-Web 响应体为 1,050,081 字节，协商 gzip 后约为 5.4 KB。压缩增加本机回环用时，传输收益取决于数据和链路带宽。发布仍需在真实文本、MLS 密文、TLS、弱网和媒体并发下测量。

## 256 个 WebSocket 订阅端

每轮启动一套独立数据库，在 32 个双人会话和 32 个六人会话间轮流提交 1 KiB 二进制消息。256 个设备同时认证并订阅，收到提示后用 REST 拉取事件页。另建一个连接订阅全部 64 个会话，暂停读取 45 秒后检查回收情况。默认速率 20 条/秒，运行 65 秒。

```sh
xmake f -m release --toolchain=clang -o build/xmake
xmake build lim-server
server=build/xmake/macosx/arm64/release/lim-server
python3 -B benchmarks/scale_256.py --server "$server" --backend sqlite
python3 -B benchmarks/scale_256.py --server "$server" --backend postgresql
```

JSON 输出包含提交成功与失败数、提示和事件投递数、慢读连接观察到的关闭情况、服务端 RSS，以及从发起提交到收到回执、提示、事件页三个阶段的 P50、P95、P99。PostgreSQL 轮次同样使用 `LIM_PG_BINDIR`。使用 `--duration 5` 可缩短运行时间，长轮次才检查慢读连接回收。额外的 `--rate 80` 轮次可观察连接在空闲期限前的回收表现。
