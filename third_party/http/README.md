# HTTP transport sources

This directory contains the headers reachable from the Cinatra server used by LIM. Cinatra is MIT licensed. Its bundled ylt components and async_simple headers use Apache-2.0. The picohttpparser notices are in its headers. Standalone Asio is provided by xmake at version 1.36.0.

The pinned source snapshot was imported from the [previous vendor checkout at `6766bab`](https://github.com/laull9/ltool/tree/6766bab31153a9d5d6513d9d159945b04e433f3d/pkgs/cinatra). It contains the Cinatra server near [Cinatra 1.0.0](https://github.com/qicosmos/cinatra/tree/1.0.0) and headers based on [async_simple v1.3](https://github.com/alibaba/async_simple/tree/v1.3). Includes that refer to Asio use its normal `asio/` prefix.

Keep the libc++ compatibility fix in `cinatra/string_resize.hpp` and local-close and peer-disconnect handling in `cinatra/coro_http_connection.hpp` when updating the snapshot. The LIM transport adapter reserves request-body capacity before allocation and handles the WebSocket handshake after validating the origin and protocol. The `lim-server` integration suite covers these behaviors, including aborting a Range download.
