task("dev-check")
    set_category("plugin")
    on_run("main")
    set_menu {
        usage = "xmake dev-check [options]",
        description = "运行 C++ 测试及 Web lint、单元测试和构建。",
        options = {
            {nil, "cpp-only", "k", nil, "只运行 C++ 全套测试。"},
            {nil, "web-only", "k", nil, "只运行 Web lint、单元测试和构建。"},
        }
    }
