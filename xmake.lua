set_xmakever("3.1.2")
set_project("lim")
set_version("0.0.2")
set_defaultmode("debug")
add_rules("mode.debug", "mode.release")

if os.projectdir() == os.scriptdir() then
    set_policy("package.requires_lock", true)
    add_rules("plugin.compile_commands.autoupdate", {outputdir = "build/ide", lsp = "clangd"})
end

add_requires("pkgconfig::sqlite3 >=3.37", "pkgconfig::libpq >=14", {system = true})

target("lim_core")
    set_kind("static")
    set_languages("cxx23")
    set_warnings("allextra", "pedantic")
    add_files("src/core/public/*.cppm", "src/protocol/public/*.cppm", {public = true})

target("lim_storage")
    set_kind("static")
    set_languages("cxx23")
    set_warnings("allextra", "pedantic")
    add_deps("lim_core")
    add_packages("pkgconfig::sqlite3", "pkgconfig::libpq")
    add_files("src/storage/public/*.cppm", {public = true})
    add_files("src/storage/*.cppm")

target("lim_demo")
    set_kind("binary")
    set_default(false)
    set_languages("cxx23")
    set_warnings("allextra", "pedantic")
    add_deps("lim_storage")
    add_files("apps/demo/*.cppm")
    add_rules("lim.database_test")
    add_tests("sqlite", "postgresql", {runargs = {"--demo"}})
target_end()


if os.projectdir() == os.scriptdir() then
    add_requires("pkgconfig::libcrypto >=3.0", "pkgconfig::libcurl >=7.85",
        "pkgconfig::libfido2 >=1.14", {system = true})
    add_requires("asio 1.36.0", {system = false})
    add_requires("yyjson 0.12.0", {system = false, configs = {cmake = false, shared = false}})

    option("grpc_rpc")
        set_default(true)
        set_showmenu(true)
        set_description("Enable the native gRPC and gRPC-Web business RPC listeners")
    option_end()

    if has_config("grpc_rpc") then
        add_requires("pkgconfig::grpc++ >=1.51", "pkgconfig::protobuf >=3.21",
            "pkgconfig::zlib >=1.2.11", {system = true})
        target("lim_rpc_types")
            set_kind("static")
            set_default(false)
            set_languages("cxx23")
            add_packages("pkgconfig::grpc++", "pkgconfig::protobuf", {public = true})
            add_rules("protobuf.cpp")
            add_files("apps/server/grpc/lim_rpc.proto", {proto_grpc_cpp_plugin = true, proto_public = true})
            on_config(function (target)
                local source = "apps/server/grpc/lim_rpc.proto"
                local dir = path.join(target:autogendir(), "rules", "protobuf", path.directory(source))
                local header = path.join(dir, "lim_rpc.grpc.pb.h")
                if os.isfile(header) and os.mtime(header) >= os.mtime(source) then
                    return
                end
                -- The module scanner can run before protobuf.cpp's prepare job on a clean build.
                import("lib.detect.find_tool")
                local protoc = assert(find_tool("protoc"), "protoc not found").program
                local plugin = assert(find_tool("grpc_cpp_plugin", {norun = true}), "grpc_cpp_plugin not found").program
                os.mkdir(dir)
                os.vrunv(protoc, {"-I" .. path.directory(source), "--cpp_out=" .. dir,
                    "--grpc_out=" .. dir, "--plugin=protoc-gen-grpc=" .. plugin, source})
            end)
        target_end()
    end

    target("lim-server")
        set_kind("binary")
        set_languages("cxx23")
        set_warnings("allextra", "pedantic")
        add_deps("lim_storage")
        add_packages("pkgconfig::libcrypto", "pkgconfig::libcurl", "pkgconfig::libfido2",
            "asio", "yyjson")
        add_sysincludedirs("third_party/http")
        add_defines("ASIO_STANDALONE")
        add_files("apps/server/*.cppm")
        if has_config("grpc_rpc") then
            add_deps("lim_rpc_types")
            add_packages("pkgconfig::zlib")
            add_defines("LIM_GRPC_RPC")
            add_files("apps/server/grpc/*.cppm")
            add_files("apps/server/grpc/*.cpp")
        end
        before_build(function (target)
            -- xmake 3.1 tracks module imports but omits these textual transport headers.
            if import("core.base.option").get("dry-run") then
                return
            end
            local updated = math.max(os.mtime("apps/server/cinatra.hpp"),
                os.mtime("third_party/http/cinatra/coro_http_connection.hpp"))
            for _, source in ipairs({"apps/server/http.cppm", "apps/server/websocket.cppm"}) do
                local object = target:objectfile(source)
                if os.isfile(object) and os.mtime(object) < updated then
                    os.rm(object)
                end
            end
        end)
        add_rules("lim.database_test")
        add_tests("sqlite", "postgresql", {runargs = {"--server"}})
    target_end()
end

includes("tests/xmake.lua")

-- 开发任务插件只在 LIM 作为顶层工程时注册，嵌入宿主时不引入 dev* 命令。
if os.projectdir() == os.scriptdir() then
    add_plugindirs("scripts/xmake/plugins")
end
